// The dashboard's API: one router behind both of Nova's listeners, the Mac's (src/server.ts, the main token) and the
// phones' (src/phone.ts, each phone's own token). Each route says whether a phone may use it ('phone') or it stays on
// the Mac ('mac', with a plain line saying why); a route that says neither counts as the Mac's, so a new route reaches
// no phone until it is classed, and test/phone-control.test.ts fails until it is. What stays on the Mac is the owner's
// "shell and keys": terminals, .env files, keys, sign-ins, pairing a phone, one-time links, the Nova browser (Nova.app's),
// and adding a project. The rest works from their phone as on the Mac, and a settings save from a phone may not change a
// command or path Nova runs or reads (phoneSettingsRefusal). Who did something is said as "<the owner's name>, on <phone>".
import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { statSync } from 'node:fs';
import { exactCall } from './approvals.ts';
import { zoneTime } from './automations.ts';
import { board } from './board.ts';
import { BrowserFailure, browserUrl } from './browser.ts';
import { readOffer, SDP_MAX } from './call.ts';
import { contextLabel, contextOf, FOCUS_KEY, focusNow } from './contexts.ts';
import { CHAT_STEPS_LATEST, type JobRow, type MailRow } from './db.ts';
import { EnvError, envFiles, readEnv, writeEnv } from './envfiles.ts';
import { AUTO_ORDER, SELF_PROJECT } from './improve.ts';
import type { Harness } from './harness.ts';
import { parseAddress, OWNER } from './mailbox.ts';
import type { Nova } from './nova.ts';
import type { PhoneRow, Phones } from './phone.ts';
import type { Push } from './push.ts';
import { qrRows } from './qr.ts';
import { readState } from './runtime.ts';
import { signInOf } from './signin.ts';
import { UpdateRefused, type SelfUpdate } from './selfupdate.ts';
import type { Settings } from './settings.ts';
import { taskList } from './tasks.ts';
import type { Terminals } from './terminal.ts';
import { streamRows, threadRoute, type ThreadAction } from './thread.ts';
import { TrackerError } from './tracker.ts';
import { carried, PRESS_MS } from './linear.ts';
import { readAudio, sendAudio, VoiceError } from './voice.ts';
import { ownerName, ownerZone } from './owner.ts';

export type Where = 'phone' | 'mac';
export type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';

/** What every answer carries: no type guessing, and no address sent on to a link's page. */
export const SAFE = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
export const NOT_PAIRED = 'This phone is not paired with Nova.';
/** How long a one-time link from `nova open` works. */
export const LINK_MS = 2 * 60_000;

/** What a route's handler gets: the request, its path's parts by name, who sent it, and ways to read and answer it. */
export interface Call {
  req: IncomingMessage; res: ServerResponse; url: URL;
  /** The path's parts, by the names its pattern gives them. */
  p: Record<string, string>;
  /** The phone that sent it, or null for the Mac. */
  phone: PhoneRow | null;
  /** Who did it, for what is recorded: "<the owner's name>, on the dashboard" or "<the owner's name>, on <phone>". */
  actor: string;
  /** Who asked, for a line that says "as … asked": "<the owner's name>" or "<the owner's name>, on <phone>,". */
  asked: string;
  /** The request's JSON. A phone's must come as JSON, and counts for nothing if the phone was cut off while it came. */
  body(limit?: number): Promise<any>;
  json(code: number, body: unknown): void;
  /** Whether the sender may still act: the Mac always, a phone while its token still works. */
  alive(): boolean;
}

/** What the routes work with: everything Nova is made of, as each listener has it. */
export interface Deps {
  h: Harness; nova: Nova; settings?: Settings; terms?: Terminals; phones?: Phones;
  /** Nova's own update and rollback (src/selfupdate.ts). */
  self?: SelfUpdate;
  /** The Mac's one-time links, and its port, for /api/links. */
  links?: Map<string, number>; port?: number;
  /** The dashboard's files on disk: an open page offers a reload when one of them changes. */
  webFiles: string[];
}

export interface Route {
  method: Method;
  /** The path as written: "/api/pulls/:project/:n/:action(merge|update)". Each :part's pattern is in PARTS, or given. */
  path: string;
  where?: Where;
  /** For a Mac-only route, why, in a plain line: "the terminal." */
  why?: string;
  /** A body that isn't JSON: a call's offer as SDP (or, for a call on ElevenLabs, JSON), or the owner's recorded speech. */
  raw?: 'sdp' | 'audio';
  re: RegExp;
  names: string[];
  run(c: Call, d: Deps): unknown;
}

/** What each named part of a path may be. */
const PARTS: Record<string, string> = {
  id: '\\d+', n: '\\d+',
  // a chat line's number, as sent: its handler answers anything but plain digits with a 400
  line: '[^/]*',
  project: '[A-Za-z0-9_.-]+', account: '[A-Za-z0-9_.-]+',
  key: '[A-Za-z][A-Za-z0-9]{0,6}-\\d{1,7}',
  role: '[a-z-]+', sample: '[A-Za-z0-9_-]+', voice: '[a-z]+', voiceId: '[A-Za-z0-9_-]{1,80}',
  // an agent's address, its slashes as they are or encoded ("demo%2Fjob3%2Fexpert")
  address: '.+',
};

/** A route. Left without `where`, it is the Mac's alone: the phone listener refuses it. */
export function route(method: Method, path: string, run: Route['run'], o: { where?: Where; why?: string; raw?: Route['raw'] } = {}): Route {
  const names: string[] = [];
  const src = path.split('/').map(seg => {
    const m = /^:(\w+)(?:\(([^)]*)\))?$/.exec(seg);
    if (!m) return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const part = m[2] ?? PARTS[m[1]];
    if (!part) throw new Error(`${path}: no pattern for :${m[1]}`);
    names.push(m[1]);
    return `(${part})`;
  }).join('/');
  return { method, path, re: new RegExp(`^${src}$`), names, run, ...o };
}
/** A route a phone may use as the Mac does. */
const phone = (method: Method, path: string, run: Route['run'], o: { raw?: Route['raw'] } = {}) => route(method, path, run, { ...o, where: 'phone' });
/** A route that stays on the Mac: the phone listener answers it with 403 and `why`. */
const mac = (why: string, method: Method, path: string, run: Route['run']) => route(method, path, run, { where: 'mac', why });

/** The routes that say neither phone nor Mac: none, or a test fails. Each counts as the Mac's meanwhile. */
export const unmarked = (routes: Route[]) => routes.filter(r => r.where !== 'phone' && r.where !== 'mac');

// ---------- helpers the pages' answers share ----------

/** Which mailboxes a message shows up in: per swarm, joint per project, Nova's, remote. */
export function mailboxesFor(h: Harness, m: MailRow): string[] {
  const boxes = new Set<string>();
  const jobAccount = (id: number | null | undefined) => (id ? h.store.job(id)?.account : undefined);
  for (const addr of [m.from_addr, m.to_addr]) {
    const a = parseAddress(addr);
    if (a.kind === 'nova' || addr.startsWith('nova/')) boxes.add('nova');
    else if (a.kind === 'lead') boxes.add(`swarm:${a.project}:${a.account}`);
    else if (a.kind === 'agent') { const acc = jobAccount(a.jobId); if (acc) boxes.add(`swarm:${a.project}:${acc}`); }
    else if (a.kind === 'watcher') boxes.add(`watch:${a.project}`);
    else if (a.kind === 'remote') boxes.add(`remote:${addr.slice(7)}`);
    else if (a.kind === 'harness' && m.job_id) { const j = h.store.job(m.job_id); if (j) boxes.add(`swarm:${j.project}:${j.account}`); }
  }
  for (const b of [...boxes]) {
    const [, project] = b.split(':');
    if (b.startsWith('swarm:') && (h.cfg.projects[project]?.accounts.length ?? 0) > 1) boxes.add(`joint:${project}`);
  }
  if (['question', 'failure'].includes(m.kind) || m.to_addr === OWNER) boxes.add('needs');
  return [...boxes];
}

/**
 * A response body as JSON in which every string, keys too, is well-formed: a lone half of a character pair reads as
 * U+FFFD. JSON.stringify writes one as a "\udXXX" escape, and Swift's JSONDecoder rejects the whole body over it, so
 * the Mac app would show Nova as not running. Only a lone half is written as such an escape, and an odd number of
 * backslashes before it means the escape is real, not text that reads like one.
 */
export function wellFormedJson(body: unknown): string {
  return (JSON.stringify(body) ?? '').replace(/(?<!\\)(\\+)ud[89a-f][0-9a-f]{2}/gi, (m, slashes: string) => (slashes.length % 2 ? `${slashes.slice(1)}\\ufffd` : m));
}

/** What a chat line is about, ready to draw: its project and context, its task (a job, objective or pull request) with a title, and the account. */
export function aboutOf(h: Harness, c: { project: string | null; job_id: number | null; objective_id: number | null; pr: number | null; account: string | null }) {
  if (!c.project) return null;
  let task: { kind: 'job' | 'objective' | 'pr'; id: number; title: string | null; href: string | null; status?: string; experts?: boolean } | null = null;
  if (c.job_id) task = { kind: 'job', id: c.job_id, title: h.store.job(c.job_id)?.title ?? null, href: null };
  // experts: its work is an expert's, so the owner's words in its thread went to its expert, not a lead (as an old
  // objective's, from before team mode was cut, did)
  else if (c.objective_id) { const o = h.objectives.get(c.objective_id); task = { kind: 'objective', id: c.objective_id, title: o?.title ?? null, href: null, status: o?.status, experts: !!o && h.objectives.byExperts(o) }; }
  else if (c.pr) {
    const x = h.pulls.get(c.project), pr = x ? [...x.open, ...x.recent].find(q => q.number === c.pr) : undefined;
    task = { kind: 'pr', id: c.pr, title: pr?.title ?? null, href: x?.repo ? `https://github.com/${x.repo}/pull/${c.pr}` : null };
  }
  const context = contextOf(h.cfg, c.project);
  return { project: c.project, projectLabel: h.cfg.projects[c.project]?.label ?? c.project, task, account: c.account, accountLabel: c.account ? h.accounts.label(c.account) : null, context, contextLabel: context ? contextLabel(h.cfg, context) : null };
}

/**
 * GET /api/chat/<id>/steps: one chat line's steps, for the fold under an older reply, which the state sends with its
 * counts only. `id` is the path's part as sent: a line's number in plain digits, or it is refused (400). A line with no
 * steps has an empty list; no such line is a 404.
 */
export function chatStepsReply(h: Harness, id: string): [status: number, body: unknown] {
  if (!/^[1-9]\d{0,14}$/.test(id)) return [400, { error: 'bad chat line id' }];
  const r = h.store.chatSteps(Number(id));
  return r ? [200, r] : [404, { error: 'no such chat line' }];
}

/** The address a pairing code's QR code opens: the phone's tailnet name, or this Mac's own listener until one is set. */
export const pairLink = (phone: NonNullable<Harness['cfg']['phone']>, code: string) => `${phone.hosts[0] ? `https://${phone.hosts[0]}` : `http://127.0.0.1:${phone.port}`}/#pair=${code}`;

/** A short fingerprint of files as they are on disk (size and last change), so an open page can tell when any changed. */
export function filesVersion(files: string[]): string {
  const hash = createHash('sha1');
  for (const f of files) {
    try { const s = statSync(f); hash.update(`${f}\0${s.size}\0${s.mtimeMs}\n`); } catch { hash.update(`${f}\0-\n`); }
  }
  return hash.digest('hex').slice(0, 12);
}

const said = (e: unknown) => String((e as Error)?.message ?? e);

/** Everything the control center draws: what /api/state answers the Mac. */
export function macState(d: Deps) {
  const { h, nova, terms } = d;
  const jobs = h.store.all<JobRow>('SELECT * FROM jobs WHERE practice IS NULL ORDER BY id DESC LIMIT 40').map(j => ({ ...j, brief: JSON.parse(j.brief), steps: h.store.steps(j.id).map(s => ({ id: s.id, key: s.key, title: s.title, role: s.role, status: s.status })) }));
  return {
    // which dashboard is on disk now: a page that loaded another one offers a reload
    ui: filesVersion(d.webFiles),
    // a reply of Nova's says how long it worked and how many steps it took: the line that folds them. Only the latest
    // CHAT_STEPS_LATEST replies carry the steps; an older one's fold fetches them from /api/chat/<id>/steps
    // the main chat's view: its own lines and the threads' headlines, since the owner last cleared it
    chat: h.store.chatLines(200, CHAT_STEPS_LATEST, true).map(c => ({ ...c, choices: c.choices ? JSON.parse(c.choices) : null, about: aboutOf(h, c) })),
    // the streams list above it: one row per objective under way, its latest line, its unread count and its Nova turn
    streams: streamRows(h, nova),
    // what the owner asked Nova for, with where each stands: the panel beside the chat
    tasks: taskList(h),
    // the owner's own tasks, in Nova's tracker, and each Linear team's copy, bounded as a push carries it: the Tasks page
    // (src/tracker.ts, src/linear.ts)
    tracker: (b => ({ ...b, linear: Object.fromEntries(Object.entries(b.linear).map(([k, c]) => [k, carried(c)])) }))(h.tracker.board()),
    // one card per objective and per request under way, each in the bucket of what it needs (board.ts)
    board: board(h),
    // how the owner works, as Nova noted it: their rules and the habits it saw, newest first, with whether each is in force
    ways: h.store.ways(),
    jobs,
    // each with the exact call it lets run once, in full: the card shows that, not the cut summary
    approvals: h.approvals.pending().map(a => ({ ...a, exact: exactCall(a) })),
    readyToMerge: h.pulls.ready(),
    news: h.automations.summary(),
    // a run due soon or under way: the Mac app keeps Nova running for it when the owner quits
    automationSoon: h.automations.soon(),
    // a command running in one of the owner's terminals: quitting the Mac app would cut it off
    terminalBusy: terms?.busy() ?? [],
    // the Nova browser in Nova.app: whether agents can drive it right now, and how many tabs it has open
    browser: { connected: h.browser.available, tabs: h.browser.tabs.length },
    drafts: h.pulls.drafts(),
    // the owner's standing orders to merge once green: shown with a Cancel until they merge or stop
    mergeOrders: h.pulls.orders().map(o => ({ ...o, allowed: JSON.parse(o.allowed), label: h.cfg.projects[o.project]?.label ?? o.project, auto: o.words === AUTO_ORDER })),
    pulls: h.pulls.all().map(x => ({ project: x.project, ours: x.open.filter(p => p.ours).length, attention: x.open.filter(p => p.ours && (p.checks === 'failure' || p.mergeable === 'CONFLICTING' || (p.behindBy ?? 0) > 0)).length })),
    // a waiting objective made from a newsletter idea says so, with the areas of safety it touches
    objectives: h.objectives.waiting().map(o => ({ ...o, done_when: JSON.parse(o.done_when), label: h.cfg.projects[o.project]?.label ?? o.project, accountLabel: h.accounts.label(o.account), news: h.ideas.forObjective(o.id) })),
    usage: Object.keys(h.cfg.accounts).map(a => ({ account: a, label: h.accounts.label(a), ...(h.accounts.usage(a) ?? {}), signIn: signInOf(h.accounts.configDir(a)), noProgram: d.settings?.noProgram?.(a) ?? null })),
    // how Nova's work lands against the owner's own, and how it was proved, per project: the plan's north star
    northStar: Object.entries(h.cfg.projects).map(([k, p]) => ({ project: k, label: p.label ?? k, landing: h.northStar.landing(k), proof: h.northStar.proof(k) })).filter(x => x.landing || x.proof.tasks),
    // every project is worked by experts, one per task
    projects: Object.entries(h.cfg.projects).map(([k, p]) => ({ key: k, label: p.label ?? k, accounts: p.accounts, repo: p.repo ?? null, base: p.base, path: p.path, paused: p.paused, auto: p.auto, context: p.context ?? null })),
    // the owner's sides of work, and the one they are focused on now: by its hours, or by their switch (focusSet: a context, 'off', or null to follow the hours)
    contexts: Object.entries(h.cfg.contexts).map(([k, c]) => ({ key: k, label: c.label, hours: c.hours ?? null })),
    focus: focusNow(h), focusSet: h.store.getKv(FOCUS_KEY) ?? null,
    // with the brief paused nothing waits for it, so Focus holds nothing back
    briefPaused: h.automations.briefPaused(),
    // Nova's voice: whether it has a key (never the key itself), its voice, and today's use against the cap
    voice: h.voice.state(),
    // the VM sessions Nova has a connection to, each waiting for the owner's next task or on one
    connections: h.desk.connections(),
    novaAccount: h.cfg.novaAccount,
    accounts: Object.fromEntries(Object.entries(h.cfg.accounts).map(([k, a]) => [k, a.label])),
    agents: h.runningAgents(),
    // what every agent is doing as its runs last showed it, aged by the read side: stale after 15 quiet minutes at work, idle 30 minutes after done.
    // Each carries its run's latest few steps and how many it has; /api/agents/<address>/steps has the whole list
    agentStates: h.store.agentStates().map(r => ({ ...r, state: readState(r) })),
    status: nova.status(),
    // the turn under way, its steps and its reply as it streams, and a quick reply beside a full turn while there is one
    nova: { thinking: nova.thinking, live: nova.live, ...(nova.aside ? { aside: nova.aside } : {}) },
    // who the owner talks with now, Nubla or Nova, and whose turn is under way
    talk: nova.talk ?? { with: 'nubla', turn: null },
    quietHours: h.cfg.quietHours ?? null,
    // what Nova calls its owner, and the time zone their days run on: the pages show their times in it
    owner: ownerName(), timeZone: ownerZone(),
    // Nova's own version: what it runs, what main has that it doesn't, an update under way, and the releases it keeps
    update: d.self ? d.self.view() : null,
    doneToday: h.store.get<{ c: number }>("SELECT count(*) c FROM jobs WHERE status = 'done' AND practice IS NULL AND updated_at >= ?", new Date(new Date().setHours(0, 0, 0, 0)).getTime())?.c ?? 0,
  };
}
/**
 * The same for a phone: without what the Mac's terminals are running, and with what is this phone's own: its name, the
 * key it subscribes to notifications with and whether Nova has its subscription, and of a live call whether calls are
 * set up, on which service (its own call's while that is on), and whether the one on is this phone's, with whom.
 */
export function phoneStateOf(d: Deps, phone: PhoneRow, push?: Push) {
  const { terminalBusy: _, ...s } = macState(d);
  const v = d.h.voice.state(), live = d.h.calls.state().live, mine = live?.phone?.id === phone.id;
  return {
    ...s,
    phone: { id: phone.id, name: phone.name },
    push: push ? { key: push.keys.publicKey, on: push.has(phone.id) } : null,
    call: { ready: v.call.ready, mine, as: mine ? live!.as : null, provider: mine ? live!.service : v.provider },
  };
}

/** Settings as a phone reads them: no remote's address (one can carry a token). */
function settingsForPhone(view: ReturnType<Settings['view']>) {
  return {
    ...view,
    projectChecks: Object.fromEntries(Object.entries(view.projectChecks).map(([k, c]) => [k, { ...c, remotes: c.remotes?.map(r => ({ name: r.name, github: r.github })) ?? null }])),
  };
}

/**
 * Why a settings save from a phone is refused, or null when it may go: it would change a command or path Nova runs
 * or reads, compared with the config as saved, whatever the page sent. A project's checkout folder, setup commands and
 * required checks, adding a project, the Claude program and the dashboard's port, the brief's list; and the same doors
 * by other names: a project's git remote (git reads it as an argument, and fetches from and pushes to it), its GitHub
 * repository (that same place by name), an account's login folder (Claude reads its settings and hooks there) or a new
 * account, the AWS profile (its own route is the Mac's), and the phone listener's port and names (its host allow-list).
 * Where Nova's own code comes from, since a phone may update Nova: the project named nova's repository and branch, and that
 * project, without which updates come from the default repository. And what spends or forgets a person's API key, which
 * is kept on the Mac: whether an account runs on one, and removing an account that does, whose saved key goes with it.
 */
export function phoneSettingsRefusal(before: any, next: any): string | null {
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  // the page fills a project's empty lists in; an empty list is the same as none written
  const list = (v: unknown) => (Array.isArray(v) && v.length ? v : null);
  const out: string[] = [];
  // only what the saved config holds as its own: "__proto__" or "constructor" names nothing saved
  const own = (o: any, k: string) => (o && typeof o === 'object' && Object.hasOwn(o, k) ? o[k] : undefined);
  const bp = before?.projects ?? {}, np = next?.projects ?? {};
  for (const [k, p] of Object.entries<any>(np)) {
    const was = own(bp, k), name = was?.label ?? k;
    if (!was) { out.push(`adding the project ${k}`); continue; }
    if (!same(p?.path, was.path)) out.push(`${name}'s folder`);
    // the remote Nova fetches from and pushes to, as git reads it: a value like "--upload-pack=…" is a command, and an
    // address elsewhere would take the owner's code (absent, it is origin)
    if (!same(p?.remote ?? 'origin', was.remote ?? 'origin')) out.push(`${name}'s git remote`);
    if (!same(p?.repo, was.repo)) out.push(`${name}'s GitHub repository`);
    // absent, it is main. On any other project a branch only says where jobs start and go
    if (k === SELF_PROJECT && !same(p?.base ?? 'main', was.base ?? 'main')) out.push(`${name}'s branch`);
    if (!same(list(p?.setup), list(was.setup))) out.push(`${name}'s setup commands`);
    if (!same(list(p?.requiredChecks), list(was.requiredChecks))) out.push(`${name}'s required checks`);
    // a comment Nova posts on GitHub in the owner's name
    if (!same(p?.reviewRequest, was.reviewRequest)) out.push(`${name}'s review request`);
  }
  const self = own(bp, SELF_PROJECT);
  if (self && !own(np, SELF_PROJECT)) out.push(`removing ${self.label ?? SELF_PROJECT}, which names where Nova's updates come from`);
  const ba = before?.accounts ?? {}, na = next?.accounts ?? {};
  for (const [k, a] of Object.entries<any>(na)) {
    const was = own(ba, k);
    if (!was) out.push(`adding the account ${k}`);
    else if (!same(a?.configDir, was.configDir)) out.push(`${was.label ?? k}'s login folder`);
    if (was && (a?.auth ?? 'login') !== (was.auth ?? 'login')) out.push(`${was.label ?? k}'s way to Claude`);
  }
  for (const [k, a] of Object.entries<any>(ba)) if (a?.auth === 'apiKey' && !own(na, k)) out.push(`removing ${a.label ?? k}, whose saved API key goes with it`);
  if (!same(next?.claudePath, before?.claudePath)) out.push('the Claude program');
  if (!same(next?.port, before?.port)) out.push("the dashboard's port");
  if (!same(next?.connectors?.awsProfile, before?.connectors?.awsProfile)) out.push('the AWS profile');
  if (!same(next?.phone, before?.phone)) out.push('the phone listener');
  return out.length ? `That stays on your Mac: ${out.join(', ')}. Change ${out.length === 1 ? 'it' : 'them'} in Settings there.` : null;
}

// ---------- the routes ----------

const needSettings = (d: Deps) => { if (!d.settings) throw new Error("Settings aren't available here."); return d.settings; };

export const ROUTES: Route[] = [
  // ---- a link that opens the control center in the owner's browser once, for `nova open` ----
  mac('one-time links to the control center.', 'POST', '/api/links', (c, d) => {
    if (!d.links) return c.json(404, { error: 'no links here' });
    for (const [code, until] of d.links) if (until <= Date.now()) d.links.delete(code);
    const code = randomBytes(24).toString('hex');
    d.links.set(code, Date.now() + LINK_MS);
    return c.json(200, { url: `http://127.0.0.1:${d.port}/?link=${code}` });
  }),

  // ---- the live stream: "something changed", Nova's reply as it streams, and for a phone, that it was cut off ----
  phone('GET', '/api/events', (c, d) => {
    const { h } = d, res = c.res;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', ...SAFE });
    let pending: NodeJS.Timeout | null = null;
    const on = () => { if (pending) return; pending = setTimeout(() => { pending = null; res.write('data: changed\n\n'); }, 250); };
    // a reply as it streams goes to the page as it is, with no refetch of the whole state
    const text = (t: { since: number; text: string; aside?: boolean; stream?: string }) => res.write(`event: nova-text\ndata: ${JSON.stringify({ since: t.since, text: t.text, ...(t.aside ? { aside: true } : {}), ...(t.stream ? { stream: t.stream } : {}) })}\n\n`);
    const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
    const stop = () => { h.store.off('changed', on); h.store.off('nova-text', text); h.store.off('phone-revoked', cut); clearInterval(ping); if (pending) clearTimeout(pending); };
    // a phone cut off hears so, and its stream ends at once
    const cut = (id: number) => { if (id !== c.phone?.id) return; stop(); res.end('event: revoked\ndata: revoked\n\n'); };
    h.store.on('changed', on);
    h.store.on('nova-text', text);
    if (c.phone) h.store.on('phone-revoked', cut);
    res.on('close', stop);
    res.write('data: hello\n\n');
  }),

  // ---- the owner's terminals, one per account: output streams here, keystrokes come back as POSTs ----
  mac('the terminal.', 'GET', '/api/terminals', (c, d) => (d.terms ? c.json(200, d.terms.list()) : c.json(404, { error: 'no terminals here' }))),
  mac('the terminal.', 'GET', '/api/terminals/:account/stream', (c, d) => {
    const { h, terms } = d, account = c.p.account;
    if (!terms || !h.cfg.accounts[account]) return c.json(404, { error: 'no such terminal' });
    try {
      const { info, output } = terms.open(account, Number(c.url.searchParams.get('cols')) || 100, Number(c.url.searchParams.get('rows')) || 30);
      c.res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      const send = (event: string, data: unknown) => c.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      const onData = (a: string, out: string) => { if (a === account) send('data', out); };
      const onExit = (a: string, code: number | null) => { if (a === account) { send('exit', { code }); c.res.end(); } };
      terms.on('data', onData); terms.on('exit', onExit);
      const ping = setInterval(() => c.res.write(': ping\n\n'), 20_000);
      c.req.on('close', () => { terms.off('data', onData); terms.off('exit', onExit); clearInterval(ping); });
      return send('init', { info, output });
    } catch (e) { return c.json(409, { error: said(e) }); }
  }),
  mac('the terminal.', 'POST', '/api/terminals/:account/:action(input|resize|close)', async (c, d) => {
    const { h, terms } = d, account = c.p.account;
    if (!terms || !h.cfg.accounts[account]) return c.json(404, { error: 'no such terminal' });
    try {
      const b = await c.body();
      if (c.p.action === 'input') { if (typeof b.data !== 'string' || b.data.length > 100_000) return c.json(400, { error: 'data required' }); terms.write(account, b.data); }
      else if (c.p.action === 'resize') terms.resize(account, Number(b.cols), Number(b.rows));
      else terms.close(account);
      return c.json(200, { ok: true });
    } catch (e) { return c.json(409, { error: said(e) }); }
  }),

  // ---- the Nova browser: Nova.app holds this stream open, runs agents' browser commands in its tabs and posts each result back ----
  mac('the Nova browser, which lives in Nova.app.', 'GET', '/api/browser/stream', (c, d) => {
    c.res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    const host = { send: (x: unknown) => { c.res.write(`data: ${JSON.stringify(x)}\n\n`); }, close: () => { c.res.end(); } };
    d.h.browser.attach(host);
    const ping = setInterval(() => c.res.write(': ping\n\n'), 20_000);
    c.req.on('close', () => { clearInterval(ping); d.h.browser.detach(host); });
    c.res.write(': hello\n\n');
  }),
  // a screenshot makes this the one big request, so it gets more room than the rest
  mac('the Nova browser, which lives in Nova.app.', 'POST', '/api/browser/result', async (c, d) => c.json(d.h.browser.result(await c.body(16_000_000)) ? 200 : 404, { ok: true })),
  mac('the Nova browser, which lives in Nova.app.', 'POST', '/api/browser/open', async (c, d) => {
    const b = await c.body();
    try {
      await d.h.browser.command({ action: 'open', owner: 'you', label: 'you', url: browserUrl(b.url) }, 10_000);
      return c.json(200, { ok: true });
    } catch (e) { return c.json(e instanceof BrowserFailure && e.code === 'browser_host_unavailable' ? 503 : 400, { error: said(e) }); }
  }),

  // ---- the .env panel in the chat: the owner reads and edits a project's .env files, and no value goes anywhere else ----
  ...(['GET /api/env', 'GET /api/env/file', 'PUT /api/env/file'] as const).map(r => {
    const [method, path] = r.split(' ') as [Method, string];
    return mac('.env files.', method, path, async (c, d) => {
      const project = d.h.cfg.projects[c.url.searchParams.get('project') ?? ''];
      if (!project) return c.json(404, { error: 'no such project' });
      try {
        if (path === '/api/env') return c.json(200, { files: envFiles(project.path) });
        if (method === 'GET') return c.json(200, readEnv(project.path, c.url.searchParams.get('path')));
        const b = await c.body();
        return c.json(200, writeEnv(project.path, b.path, b.content, b.version));
      } catch (e) {
        if (e instanceof EnvError) return c.json(e.status, { error: e.message, ...(e.version ? { version: e.version } : {}) });
        throw e;
      }
    });
  }),

  // ---- the owner's phones: the list and cutting one off from any of them; a code that pairs a new one only on the Mac ----
  phone('GET', '/api/phones', (c, d) => {
    if (!d.phones) return c.json(404, { error: 'Phone access is off.' });
    const p = d.h.cfg.phone;
    return c.json(200, { on: !!p, port: p?.port ?? null, hosts: p?.hosts ?? [], address: p?.hosts[0] ? `https://${p.hosts[0]}` : null, phones: d.phones.list(), pairing: d.phones.pairing() });
  }),
  mac('pairing a new phone.', 'POST', '/api/phones/pair', (c, d) => {
    const { h, phones } = d;
    if (!phones) return c.json(404, { error: 'Phone access is off.' });
    if (!h.cfg.phone) return c.json(409, { error: 'Phone access is off: add "phone" to nova.config.json and restart Nova.' });
    const { code, until } = phones.newCode();
    const link = pairLink(h.cfg.phone, code);
    return c.json(200, { code, until, url: link, qr: qrRows(link) });
  }),
  mac('pairing a new phone.', 'DELETE', '/api/phones/pair', (c, d) => (d.phones ? c.json(200, { cancelled: d.phones.cancelCode() }) : c.json(404, { error: 'Phone access is off.' }))),
  phone('POST', '/api/phones/:id/revoke', (c, d) => {
    if (!d.phones) return c.json(404, { error: 'Phone access is off.' });
    return d.phones.revoke(Number(c.p.id), c.actor) ? c.json(200, { ok: true }) : c.json(404, { error: 'no such phone' });
  }),
  phone('POST', '/api/phones/:id/test', async (c, d) => {
    const id = Number(c.p.id), push = d.phones?.push;
    if (!push?.has(id)) return c.json(409, { error: "That phone hasn't turned notifications on." });
    return c.json(200, { sent: await push.send({ title: 'A test from Nova', body: `Sent from ${c.phone ? c.phone.name : 'your Mac'}. Notifications reach this phone.`, view: 'talk', tag: 'push-test' }, id) });
  }),

  // ---- what the pages draw ----
  phone('GET', '/api/state', (c, d) => c.json(200, c.phone ? phoneStateOf(d, c.phone, d.phones?.push) : macState(d))),
  phone('GET', '/api/activity', (c, d) => c.json(200, d.h.store.all<any>('SELECT e.*, j.title AS job_title, j.project AS project FROM events e LEFT JOIN jobs j ON j.id = e.job_id ORDER BY e.id DESC LIMIT 400'))),
  phone('GET', '/api/mail', (c, d) => c.json(200, d.h.store.all<MailRow>('SELECT * FROM mail ORDER BY id DESC LIMIT 500').map(m => ({ ...m, files: m.files ? JSON.parse(m.files) : [], boxes: mailboxesFor(d.h, m) })))),
  // one agent's whole list of steps from its latest run, and when that run started: the state carries only the latest few
  phone('GET', '/api/agents/:address/steps', (c, d) => {
    let address: string;
    try { address = decodeURIComponent(c.p.address); } catch { return c.json(400, { error: 'bad address' }); }
    const r = d.h.store.agentSteps(address);
    return r ? c.json(200, { address, since: r.since, steps: r.steps }) : c.json(404, { error: 'no such agent' });
  }),
  // one chat line's steps, for the fold under an older reply of Nova's
  phone('GET', '/api/chat/:line/steps', (c, d) => c.json(...chatStepsReply(d.h, c.p.line))),
  phone('GET', '/api/jobs/:id', (c, d) => {
    const { h } = d, j = h.store.job(Number(c.p.id));
    if (!j) return c.json(404, { error: 'no such job' });
    return c.json(200, { ...j, brief: JSON.parse(j.brief), review: j.review ? JSON.parse(j.review) : null, steps: h.store.steps(j.id).map(s => ({ ...s, report: s.report ? JSON.parse(s.report) : null })), board: h.store.board(j.id), events: h.store.all('SELECT * FROM events WHERE job_id = ? ORDER BY id DESC LIMIT 300', j.id) });
  }),
  // ---- the owner's tasks, from the Tasks page: one they add, or a change to one ----
  phone('POST', '/api/tracker', async (c, d) => {
    const b = await c.body(100_000);
    try { return c.json(201, d.h.tracker.add(b.context, b, 'ziad')); } catch (e) { if (e instanceof TrackerError) return c.json(400, { error: e.message }); throw e; }
  }),
  // A Linear team's issues read again: Tasks opening on a copy over a minute old, or Refresh, at most every 30 seconds
  // from anywhere. Nothing in the request picks a tool, an account or a team: only whether the page opened or the owner pressed
  phone('POST', '/api/tracker/linear/refresh', async (c, d) => {
    const b = await c.body(10_000);
    const r = d.h.linear.ask(b?.why === 'open' ? 'open' : 'press');
    if (r.wait != null) return c.json(429, { error: `Nova read Linear ${Math.max(0, PRESS_MS / 1000 - r.wait)} s ago: refresh again in ${r.wait} s.` });
    return c.json(200, r);
  }),
  phone('POST', '/api/tracker/:key', async (c, d) => {
    const b = await c.body(100_000);
    try { return c.json(200, d.h.tracker.edit(c.p.key, b)); } catch (e) { if (e instanceof TrackerError) return c.json(e.missing ? 404 : 400, { error: e.message }); throw e; }
  }),

  // ---- talking to Nova: the owner's words, and their answer under one of its questions ----
  phone('POST', '/api/say', async (c, d) => {
    const b = await c.body();
    const text = typeof b.text === 'string' ? b.text.trim() : '';
    if (!text) return c.json(400, { error: 'text required' });
    // from a phone their words are the phone's: a typed "merge 12" offers the merge dialog there, and never merges at once
    return c.json(200, { reply: await d.nova.hear(text, c.phone ? { via: 'phone' } : {}) });
  }),
  // a button the owner pressed under Nova's question, or their own answer typed under it: it reaches Nova as their reply; under an
  // approval Nova put to them, plain code decides it from their answer; a thread's question is answered in its thread
  phone('POST', '/api/chat/:id/choose', async (c, d) => {
    const b = await c.body();
    const answer = typeof b.answer === 'string' ? b.answer.trim() : '';
    if (!answer) return c.json(400, { error: 'answer required' });
    const r = await d.nova.answer(Number(c.p.id), answer, c.phone ? 'phone' : undefined);
    return r ? c.json(200, r) : c.json(409, { error: 'That question was already answered.' });
  }),
  phone('POST', '/api/approvals/:id', async (c, d) => {
    const { h } = d, b = await c.body();
    if (typeof b.approve !== 'boolean') return c.json(400, { error: 'approve must be true or false' });
    const r = h.approvals.decide(Number(c.p.id), b.approve);
    if (!r) return c.json(409, { error: 'That approval was already decided.' });
    h.store.say('system', `${ownerName()} ${r.status === 'approved' ? 'approved' : 'rejected'} #${r.id}${c.phone ? ` on ${c.phone.name}` : ''}: ${r.summary}`, r.job_id ? { project: h.store.job(r.job_id)?.project, jobId: r.job_id } : {});
    return c.json(200, r);
  }),

  // ---- pull requests: reads for everyone; merge, update, ready and draft only on the owner's press ----
  phone('GET', '/api/pulls', (c, d) => {
    const { h } = d;
    return c.json(200, { projects: h.pulls.all().map(x => ({ ...x, label: h.cfg.projects[x.project]?.label ?? x.project, mergeMethodSet: h.cfg.projects[x.project]?.mergeMethod ?? null, noise: h.pulls.noise(x.project), orders: h.pulls.orders(x.project).map(o => ({ ...o, allowed: JSON.parse(o.allowed), auto: o.words === AUTO_ORDER })) })), keepCurrent: h.cfg.keepPullsCurrent, pollMinutes: h.cfg.githubPollMinutes });
  }),
  phone('POST', '/api/pulls/refresh', async (c, d) => {
    const project = c.url.searchParams.get('project');
    if (project && !d.h.cfg.projects[project]) return c.json(404, { error: 'no such project' });
    await d.h.pulls.refresh(project ?? undefined);
    return c.json(200, { ok: true });
  }),
  phone('POST', '/api/pulls/:project/count-again', async (c, d) => {
    const b = await c.body();
    if (!d.h.cfg.projects[c.p.project] || typeof b.name !== 'string') return c.json(400, { error: 'project and check name required' });
    return d.h.pulls.countAgain(c.p.project, b.name, `${ownerName()} asked`) ? c.json(200, { ok: true }) : c.json(409, { error: 'That check is counted already.' });
  }),
  phone('POST', '/api/pulls/:project/:n/later', async (c, d) => {
    const b = await c.body();
    if (!d.h.cfg.projects[c.p.project] || typeof b.head !== 'string') return c.json(400, { error: 'project and head required' });
    d.h.pulls.later(c.p.project, Number(c.p.n), b.head);
    return c.json(200, { ok: true });
  }),
  phone('POST', '/api/orders/:id/cancel', (c, d) => (d.h.pulls.cancelOrder(Number(c.p.id), 'you cancelled it', { owner: true }) ? c.json(200, { ok: true }) : c.json(409, { error: 'That order is not waiting any more.' }))),
  phone('POST', '/api/drafts/:id/:action(post|discard)', async (c, d) => {
    const b = await c.body();
    try {
      if (c.p.action === 'discard') return d.h.pulls.discardDraft(Number(c.p.id)) ? c.json(200, { ok: true }) : c.json(409, { error: 'That draft is not waiting any more.' });
      return c.json(200, { url: await d.h.pulls.postDraft(Number(c.p.id), typeof b.body === 'string' ? b.body : undefined, c.phone ? `${ownerName()}, on ${c.phone.name}` : ownerName()) });
    } catch (e) { return c.json(409, { error: said(e) }); }
  }),
  // a merge names the exact commit the owner saw, and merges with a failed or running check only when they named it: from
  // their phone too, where the same merge dialog asks them first
  phone('POST', '/api/pulls/:project/:n/:action(merge|update)', async (c, d) => {
    const { h } = d, b = await c.body();
    if (!h.cfg.projects[c.p.project]) return c.json(404, { error: 'no such project' });
    if (typeof b.head !== 'string' || !/^[0-9a-f]{40}$/.test(b.head)) return c.json(400, { error: 'the head commit you saw is required' });
    try {
      const accept = Array.isArray(b.accept) ? b.accept.filter((x: unknown): x is string => typeof x === 'string') : [];
      const text = c.p.action === 'merge' ? await h.pulls.merge(c.p.project, Number(c.p.n), b.head, c.asked, accept) : await h.pulls.updateBranch(c.p.project, Number(c.p.n), b.head, c.asked);
      return c.json(200, { text });
    } catch (e) { return c.json(409, { error: said(e) }); }
  }),
  // the owner's Ready and Draft buttons: one of their own pull requests, never a teammate's or a fork's (setDraft reads GitHub again)
  phone('POST', '/api/pulls/:project/:n/:action(ready|draft)', async (c, d) => {
    if (!d.h.cfg.projects[c.p.project]) return c.json(404, { error: 'no such project' });
    try { return c.json(200, { text: await d.h.pulls.setDraft(c.p.project, Number(c.p.n), c.p.action === 'draft', c.asked) }); } catch (e) { return c.json(409, { error: said(e) }); }
  }),

  // ---- an objective's thread: its whole story, the owner's words to Nova there or straight to its expert, and where they last read it ----
  // the phone's thread is the phone's view of it: nothing of Nova's notes on the code, its accounts or its paths
  phone('GET', '/api/objectives/:id/thread', async (c, d) => c.json(...(await threadRoute(d.h, d.nova, Number(c.p.id), 'thread', 'GET', async () => ({}), c.phone ? 'phone' : undefined)))),
  phone('POST', '/api/objectives/:id/:action(say|nova|seen)', async (c, d) => c.json(...(await threadRoute(d.h, d.nova, Number(c.p.id), c.p.action as ThreadAction, 'POST', () => c.body(), c.phone ? 'phone' : undefined)))),
  phone('POST', '/api/objectives/:id/:action(start|drop)', (c, d) => {
    try {
      const o = c.p.action === 'start' ? d.h.objectives.start(Number(c.p.id), c.actor) : d.h.objectives.cancel(Number(c.p.id), c.actor);
      return o ? c.json(200, o) : c.json(409, { error: 'That work is no longer waiting to start.' });
    } catch (e) { return c.json(409, { error: said(e) }); }
  }),

  // ---- how the owner works: Nova's notes, which they read, edit, switch off or delete ----
  phone('GET', '/api/ways', (c, d) => c.json(200, d.h.store.ways())),
  phone('PUT', '/api/ways/:id', async (c, d) => {
    const { h } = d, w = h.store.way(Number(c.p.id));
    if (!w) return c.json(404, { error: 'no such note' });
    const b = await c.body();
    const text = typeof b.text === 'string' ? b.text.replace(/\s+/g, ' ').trim() : undefined;
    if (text !== undefined && (!text || text.length > 300)) return c.json(400, { error: 'Say it in one sentence, up to 300 characters.' });
    if (b.active !== undefined && typeof b.active !== 'boolean') return c.json(400, { error: 'active is true or false' });
    h.store.updateWay(w.id, { ...(text !== undefined ? { text } : {}), ...(b.active !== undefined ? { active: b.active ? 1 : 0 } : {}) });
    return c.json(200, h.store.way(w.id));
  }),
  phone('DELETE', '/api/ways/:id', (c, d) => {
    const w = d.h.store.way(Number(c.p.id));
    if (!w) return c.json(404, { error: 'no such note' });
    d.h.store.deleteWay(w.id);
    return c.json(200, { ok: true });
  }),

  // ---- automations and the newsletter ----
  phone('GET', '/api/automations', (c, d) => {
    const a = d.h.automations, list = a.list();
    // a run's time reads on its automation's clock, as its next one does: the owner's zone for one since deleted
    const tz = new Map(list.map(x => [x.id, x.tz]));
    return c.json(200, {
      automations: list.map(x => { const next = a.next(x); return { ...x, times: a.times(x), next, nextText: next ? zoneTime(x.tz, next) : null, running: a.isRunning(x.id) }; }),
      runs: a.runs(60).map(r => ({ ...r, atText: zoneTime(tz.get(r.automation_id) ?? ownerZone(), r.at) })),
    });
  }),
  phone('POST', '/api/automations', async (c, d) => { try { return c.json(200, d.h.automations.create(await c.body())); } catch (e) { return c.json(400, { error: said(e) }); } }),
  phone('PUT', '/api/automations/:id', async (c, d) => { try { return c.json(200, d.h.automations.update(Number(c.p.id), await c.body())); } catch (e) { return c.json(400, { error: said(e) }); } }),
  phone('DELETE', '/api/automations/:id', (c, d) => { try { d.h.automations.remove(Number(c.p.id)); return c.json(200, { ok: true }); } catch (e) { return c.json(400, { error: said(e) }); } }),
  phone('POST', '/api/automations/:id/:action(run|pause)', async (c, d) => {
    const { h } = d, id = Number(c.p.id);
    try {
      if (c.p.action === 'pause') { const b = await c.body(); h.automations.setPaused(id, b.paused === true); return c.json(200, { ok: true }); }
      if (!h.automations.get(id)) return c.json(404, { error: 'no such automation' });
      // the run goes on in the background; the page follows it through the live updates. A press that starts none hears why
      const why = h.automations.whyNot(id);
      void h.automations.run(id, 'manual').catch(e => h.store.event('automation-error', String(e)));
      return why ? c.json(409, { error: why }) : c.json(200, { started: true });
    } catch (e) { return c.json(400, { error: said(e) }); }
  }),
  phone('GET', '/api/news', (c, d) => {
    const { h } = d, a = h.automations, parse = (x: any) => ({ ...x, links: JSON.parse(x.links) });
    const q = c.url.searchParams.get('q') ?? '';
    return c.json(200, {
      current: a.news('current').map(parse), saved: a.news('saved').map(parse), archive: a.news('archive', q).map(parse), summary: a.summary(), digestId: a.list().find(x => x.kind === 'digest')?.id ?? null,
    });
  }),
  phone('POST', '/api/news/:id/:action(save|unsave|read)', (c, d) => {
    try {
      if (c.p.action === 'read') d.h.automations.read(Number(c.p.id)); else d.h.automations.save(Number(c.p.id), c.p.action === 'save');
      return c.json(200, { ok: true });
    } catch (e) { return c.json(400, { error: said(e) }); }
  }),

  // ---- Nova's voice: a line read aloud, the owner's speech heard, live calls, and from Settings the voice; its keys stay on the Mac ----
  phone('GET', '/api/voice', (c, d) => c.json(200, d.h.voice.state())),
  phone('GET', '/api/voice/chat/:id', (c, d) => sendAudio(c.res, () => d.h.voice.speakChat(Number(c.p.id)), SAFE)),
  phone('GET', '/api/voice/sample/:sample', (c, d) => sendAudio(c.res, () => d.h.voice.sample(c.p.sample), SAFE)),
  // one of OpenAI's voices to try in Settings, saying the same sentence as the others
  phone('GET', '/api/voice/openai-sample/:voice', (c, d) => sendAudio(c.res, () => d.h.voice.openaiSample(c.p.voice, c.url.searchParams.get('as') === 'nubla' ? 'nubla' : undefined), SAFE)),
  // a live call: on OpenAI the page's WebRTC offer in, OpenAI's answer and who the call is with out; on ElevenLabs
  // (?service=elevenlabs, an empty JSON body) a one-time ticket for the call's sound out, which the page's socket opens
  // on this same listener (callStream). The keys, the session and Nova's side of the call stay here. A phone's call is
  // that phone's: only it may hand it over, end it or join it
  phone('POST', '/api/voice/call', async (c, d) => {
    const { h, nova } = d;
    const asked = c.url.searchParams.get('service');
    if (asked !== null && asked !== 'openai' && asked !== 'elevenlabs') return c.json(400, { error: 'service is openai or elevenlabs' });
    const eleven = asked === 'elevenlabs';
    if (c.phone) {
      const type = String(c.req.headers['content-type'] ?? '');
      if (eleven ? !/^application\/json\s*(;|$)/i.test(type) : !/^application\/sdp\s*(;|$)/i.test(type)) return c.json(415, { error: eleven ? 'send JSON' : 'send the call offer as SDP' });
      if (Number(c.req.headers['content-length']) > SDP_MAX) return c.json(413, { error: 'That call offer is too large.' });
    }
    try {
      // the call hands what the owner asks for to this Nova
      h.calls.nova ??= nova;
      const offer = eleven ? (await c.body(1_000), '') : await readOffer(c.req);
      // the sender was checked when the headers came: a phone cut off while its offer was on its way gets no call
      if (!c.alive()) return c.json(401, { error: NOT_PAIRED });
      // ?switch=1 hands the call that is on over to the other one, Nubla or Nova, when the owner asked for them, or with
      // ?service= to the other service
      const r = await h.calls.start(offer, c.phone ? 'phone' : 'dashboard', { switching: c.url.searchParams.get('switch') === '1', service: eleven ? 'elevenlabs' : 'openai', ...(c.phone ? { phone: { id: c.phone.id, name: c.phone.name } } : {}) });
      if ('ticket' in r) return c.json(201, { service: 'elevenlabs', as: r.as, ticket: r.ticket, rate: r.rate });
      c.res.writeHead(201, { 'content-type': 'application/sdp', 'cache-control': 'no-store', 'x-call-as': r.as, ...SAFE });
      return c.res.end(r.answer);
    } catch (e) {
      if (e instanceof Refused) throw e;
      return c.json(e instanceof VoiceError ? 409 : 500, { error: said(e) });
    }
  }, { raw: 'sdp' }),
  // the one switch: reading aloud, hearing and calls move to the other service, once it has all it needs. It holds no key
  phone('POST', '/api/voice/provider', async (c, d) => voiceAct(c, async () => { const b = await c.body(1_000); return d.h.voice.setProvider(b.provider, c.actor); })),
  // the owner's ElevenLabs voices to pick Nova's and Nubla's from, and one of them saying the sample sentence: the key stays here
  phone('GET', '/api/voice/elevenlabs/voices', (c, d) => voiceAct(c, async () => ({ voices: await d.h.voice.library() }))),
  phone('GET', '/api/voice/elevenlabs/voices/:voiceId/sample', (c, d) => sendAudio(c.res, () => d.h.voice.elevenSample(c.p.voiceId, c.url.searchParams.get('as') === 'nubla' ? 'nubla' : undefined), SAFE)),
  phone('POST', '/api/voice/call/end', (c, d) => {
    if (!c.phone) { d.h.calls.end(); return c.json(200, d.h.voice.state()); }
    return d.h.calls.end(`${ownerName()} hung up on ${c.phone.name}`, c.phone.id) ? c.json(200, { ok: true }) : c.json(409, { error: "That call isn't this phone's." });
  }),
  // the page's connection to the call is up, so a call that went over can greet them
  phone('POST', '/api/voice/call/joined', (c, d) => {
    if (!c.phone) { d.h.calls.joined(); return c.json(200, {}); }
    return d.h.calls.joined(c.phone.id) ? c.json(200, { ok: true }) : c.json(409, { error: "That call isn't this phone's." });
  }),
  phone('POST', '/api/voice/listen', async (c, d) => {
    try {
      const audio = await readAudio(c.req);
      if (!c.alive()) return c.json(401, { error: NOT_PAIRED });
      return c.json(200, { text: await d.h.voice.listen(audio, String(c.req.headers['content-type'] ?? '')) });
    } catch (e) { return c.json(e instanceof VoiceError ? 409 : 500, { error: said(e) }); }
  }, { raw: 'audio' }),
  mac('the voice keys.', 'POST', '/api/voice/key', async (c, d) => voiceAct(c, async () => { const b = await c.body(); d.h.voice.setKey(typeof b.key === 'string' ? b.key : null); return d.h.voice.state(); })),
  // the OpenAI key for live calls: saved, then checked against GPT-Live-1 so Settings can say whether it works
  mac('the voice keys.', 'POST', '/api/voice/openai-key', async (c, d) => voiceAct(c, async () => {
    const b = await c.body(), k = typeof b.key === 'string' ? b.key.trim() : '';
    d.h.voice.setOpenaiKey(k || null);
    if (k) await d.h.voice.checkOpenai();
    return d.h.voice.state();
  })),
  phone('POST', '/api/voice/design', async (c, d) => voiceAct(c, async () => { const b = await c.body(); return { samples: await d.h.voice.design(String(b.description ?? '')) }; })),
  phone('POST', '/api/voice/pick', async (c, d) => voiceAct(c, async () => { const b = await c.body(); return d.h.voice.pick(String(b.id ?? ''), String(b.name ?? '')); })),

  // ---- a VM session's connection, closed when the owner says so ----
  phone('POST', '/api/remote/disconnect', async (c, d) => {
    const b = await c.body();
    return d.h.desk.disconnect(String(b.session ?? ''), `${ownerName()} closed it`) ? c.json(200, { connections: d.h.desk.connections() }) : c.json(404, { error: 'No connection to that session is open.', connections: d.h.desk.connections() });
  }),
  // ---- Focus: on for one context whatever its hours, off, or following the contexts' hours ----
  phone('POST', '/api/focus', async (c, d) => {
    const { h } = d, b = await c.body(), to = b.context === null || b.context === undefined ? null : String(b.context);
    if (to !== null && to !== 'off' && !h.cfg.contexts[to]) return c.json(400, { error: `There is no context called ${to}.` });
    if (to === null) h.store.run('DELETE FROM kv WHERE key = ?', FOCUS_KEY); else h.store.setKv(FOCUS_KEY, to);
    h.store.event('focus', to === null ? 'Focus follows the work hours' : to === 'off' ? 'Focus is off' : `Focus is on ${contextLabel(h.cfg, to)}`);
    h.store.changed('focus');
    return c.json(200, { ok: true, focus: focusNow(h) });
  }),

  // ---- projects: added on the Mac (it names a folder, and may clone into it), paused from anywhere ----
  mac('adding a project, which names a folder on your Mac.', 'POST', '/api/projects', async (c, d) => {
    try { return c.json(200, await needSettings(d).addProject(await c.body())); } catch (e) { return c.json(400, { error: said(e) }); }
  }),
  phone('POST', '/api/projects/:project/pause', async (c, d) => {
    const b = await c.body();
    try { needSettings(d).setPaused(c.p.project, b.paused === true); return c.json(200, { ok: true }); } catch (e) { return c.json(400, { error: said(e) }); }
  }),
  // auto mode's switch: the Projects page's, after its warning there (a phone runs the same page). The owner's typed
  // "auto on <project>" is the only other way on; no agent tool and no settings save turns it on (src/settings.ts setAuto)
  phone('POST', '/api/projects/:project/auto', async (c, d) => {
    const b = await c.body();
    try { return c.json(200, { ok: true, line: needSettings(d).setAuto(c.p.project, b.auto === true, c.asked) }); } catch (e) { return c.json(400, { error: said(e) }); }
  }),
  phone('POST', '/api/jobs/:id/cancel', (c, d) => {
    if (!d.h.store.job(Number(c.p.id))) return c.json(404, { error: 'no such job' });
    d.h.cancelJob(Number(c.p.id), c.actor);
    return c.json(200, { ok: true });
  }),

  // ---- connectors: where each is connected and switching one on from anywhere; Nova's own AWS profile and OpenRouter key on the Mac ----
  phone('GET', '/api/connectors', (c, d) => c.json(200, d.h.connectors.view())),
  phone('POST', '/api/connectors/refresh', async (c, d) => {
    const b = await c.body();
    if (b.account && b.account !== 'nova' && !d.h.cfg.accounts[b.account]) return c.json(404, { error: 'no such account' });
    await d.h.connectors.refresh(b.account || undefined);
    return c.json(200, d.h.connectors.view());
  }),
  phone('POST', '/api/connectors/enable', async (c, d) => {
    const b = await c.body();
    if (typeof b.service !== 'string' || !/^[a-z0-9-]+$/.test(b.service)) return c.json(400, { error: 'service required' });
    const settings = needSettings(d), raw = settings.raw();
    raw.connectors = { enabled: [], ...(raw.connectors ?? {}) };
    const on = new Set<string>(raw.connectors.enabled);
    if (b.enabled) on.add(b.service); else on.delete(b.service);
    raw.connectors.enabled = [...on].sort();
    try { settings.save(raw); } catch (e) { return c.json(400, { error: said(e) }); }
    return c.json(200, d.h.connectors.view());
  }),
  mac('the AWS profile.', 'POST', '/api/connectors/aws', async (c, d) => {
    const b = await c.body();
    const settings = needSettings(d), raw = settings.raw();
    raw.connectors = { enabled: [], ...(raw.connectors ?? {}) };
    const profile = typeof b.profile === 'string' ? b.profile.trim() : '';
    if (profile && !/^[A-Za-z0-9_.@+-]+$/.test(profile)) return c.json(400, { error: 'That is not an AWS profile name.' });
    if (profile) raw.connectors.awsProfile = profile; else delete raw.connectors.awsProfile;
    try { settings.save(raw); } catch (e) { return c.json(400, { error: said(e) }); }
    await d.h.connectors.refresh('nova');
    return c.json(200, d.h.connectors.view());
  }),
  mac('the OpenRouter key.', 'POST', '/api/connectors/openrouter', async (c, d) => {
    const b = await c.body();
    await d.h.connectors.setOpenRouterKey(typeof b.key === 'string' && b.key.trim() ? b.key.trim() : null);
    return c.json(200, d.h.connectors.view());
  }),

  // ---- settings: read from anywhere; saved from a phone only when no command or path Nova runs or reads changes ----
  phone('GET', '/api/settings', (c, d) => { const v = needSettings(d).view(); return c.json(200, c.phone ? settingsForPhone(v) : v); }),
  phone('PUT', '/api/settings', async (c, d) => {
    const settings = needSettings(d), b = await c.body();
    if (!b.config || typeof b.config !== 'object' || Array.isArray(b.config)) return c.json(400, { error: 'config required' });
    if (c.phone) { const no = phoneSettingsRefusal(settings.raw(), b.config); if (no) return c.json(403, { error: no }); }
    try { return c.json(200, settings.save(b.config, c.asked)); } catch (e) { return c.json(400, { error: said(e) }); }
  }),
  // ---- GitHub through the owner's gh: their repositories and their branches from anywhere; its sign-in on the Mac ----
  mac('signing in to GitHub.', 'GET', '/api/github/auth', async (c, d) => c.json(200, await needSettings(d).githubAuth())),
  mac('signing in to GitHub.', 'POST', '/api/github/login', (c, d) => c.json(200, needSettings(d).githubLogin())),
  mac('signing in to GitHub.', 'DELETE', '/api/github/login', (c, d) => (needSettings(d).cancelGithubLogin() ? c.json(200, { ok: true }) : c.json(409, { error: 'No GitHub sign-in is under way.' }))),
  phone('GET', '/api/github/repos', async (c, d) => { try { return c.json(200, await needSettings(d).githubRepos(c.url.searchParams.get('refresh') === '1')); } catch (e) { return c.json(502, { error: said(e) }); } }),
  phone('GET', '/api/github/branches', async (c, d) => { try { return c.json(200, await needSettings(d).githubBranches(c.url.searchParams.get('repo') ?? '', c.url.searchParams.get('q') ?? '')); } catch (e) { return c.json(400, { error: said(e) }); } }),
  phone('GET', '/api/github', async (c, d) => { try { return c.json(200, await needSettings(d).repoInfo(c.url.searchParams.get('repo') ?? '', c.url.searchParams.get('branch') ?? '')); } catch (e) { return c.json(400, { error: said(e) }); } }),
  phone('PUT', '/api/roles/:role', async (c, d) => {
    const b = await c.body();
    try { needSettings(d).setRole(c.p.role, String(b.model), b.effort ? String(b.effort) : null); return c.json(200, { ok: true }); } catch (e) { return c.json(400, { error: said(e) }); }
  }),
  // ---- Claude accounts: checking a sign-in on the Mac, reading their usage from anywhere. A sign-in itself happens outside
  // Nova (src/signin.ts), and ends no process of Nova's, so this press is what reads the account again before the next look ----
  mac('checking a Claude sign-in.', 'POST', '/api/accounts/:account/auth', async (c, d) => {
    if (!d.h.cfg.accounts[c.p.account]) return c.json(404, { error: 'no such account' });
    const auth = await needSettings(d).checkAuth(c.p.account);
    await d.h.accounts.refresh(c.p.account, d.h.cfg.claudePath).catch(() => {});
    // the mark that read left: one that failed leaves the old one, whatever Claude said just now, so the page can say so
    return c.json(200, { ...auth, status: d.h.accounts.usage(c.p.account)?.status ?? null });
  }),
  phone('POST', '/api/accounts/:account/refresh', async (c, d) => {
    if (!d.h.cfg.accounts[c.p.account]) return c.json(404, { error: 'no such account' });
    await needSettings(d).look(c.p.account);
    return c.json(200, d.h.accounts.usage(c.p.account));
  }),
  // an API-key account's key, written from Settings into secrets.json, or with an empty one removed: no answer ever holds it
  mac('the API keys.', 'POST', '/api/accounts/:account/key', async (c, d) => {
    if (!Object.hasOwn(d.h.cfg.accounts, c.p.account)) return c.json(404, { error: 'no such account' });
    const b = await c.body(10_000);
    if (typeof b.key !== 'string') return c.json(400, { error: 'key required' });
    try { d.h.accounts.setKey(c.p.account, b.key); } catch (e) { return c.json(400, { error: said(e) }); }
    return c.json(200, { ok: true, key: d.h.accounts.keySource(c.p.account) });
  }),
  // ---- Nova's own update and rollback: only to main's head as Nova reads it, or to a release it keeps; from the phone
  // too, with a confirm, since they run only code the owner already merged: the repository and branch they read from
  // change only on the Mac (phoneSettingsRefusal) ----
  phone('GET', '/api/update', (c, d) => (d.self ? c.json(200, d.self.view()) : c.json(404, { error: NO_UPDATES }))),
  phone('POST', '/api/update/check', async (c, d) => {
    if (!d.self) return c.json(404, { error: NO_UPDATES });
    await c.body(1_000);
    try { await d.self.check(); } catch { /* the view says why */ }
    return c.json(200, d.self.view());
  }),
  phone('POST', '/api/update', (c, d) => updateAct(c, d, (self, b) => self.update(b.sha, { now: b.now === true, by: c.asked }))),
  phone('POST', '/api/update/cancel', (c, d) => updateAct(c, d, async self => { if (!self.cancel(c.asked)) throw new UpdateRefused(409, 'No update is waiting to be cancelled.'); return 'Cancelled: nothing switches.'; })),
  phone('POST', '/api/releases/rollback', (c, d) => updateAct(c, d, (self, b) => self.rollback(b.sha, { now: b.now === true, by: c.asked }))),

  // ---- the owner's own line to Nova or an agent, from the Map ----
  phone('POST', '/api/mail', async (c, d) => {
    const { h, nova } = d, b = await c.body();
    const to = String(b.to ?? ''), t = parseAddress(to);
    // a lead from before team mode was cut has no one reading its mail any more
    if (!['agent', 'nova'].includes(t.kind)) return c.json(400, { error: t.kind === 'lead' ? 'team mode is gone, and no lead reads its mail: write to Nova or an expert' : 'you can write to Nova or an agent' });
    const row = h.mail.send({ from: OWNER, to, kind: 'from-ziad', project: t.project ?? null, jobId: b.job_id ?? t.jobId ?? null, subject: String(b.subject ?? `From ${ownerName()}`).slice(0, 200), body: String(b.body ?? '') });
    // from a phone, their words to Nova are the phone's: no quick merge there either
    if (t.kind === 'nova') void nova.hear(String(b.body ?? ''), c.phone ? { via: 'phone' } : {}).catch(() => {});
    return c.json(200, row);
  }),
];

const NO_UPDATES = "Nova's updates aren't available here.";
/**
 * An update, a cancel or a rollback: its body may name a commit (`sha`) and `now`, nothing else, so no path or other
 * place ever reaches it. What the request named is checked against GitHub's main or Nova's own record before anything runs.
 */
async function updateAct(c: Call, d: Deps, act: (self: SelfUpdate, b: { sha?: unknown; now?: unknown }) => Promise<string>) {
  if (!d.self) return c.json(404, { error: NO_UPDATES });
  const b = await c.body(2_000);
  if (!b || typeof b !== 'object' || Array.isArray(b)) return c.json(400, { error: 'Send JSON.' });
  const extra = Object.keys(b).filter(k => k !== 'sha' && k !== 'now');
  if (extra.length) return c.json(400, { error: `Nova updates only to a commit it names itself: ${extra.join(', ')} isn't something an update takes.` });
  try { return c.json(202, { text: await act(d.self, b), update: d.self.view() }); } catch (e) {
    if (e instanceof UpdateRefused) return c.json(e.status, { error: e.message, update: d.self.view() });
    throw e;
  }
}
async function voiceAct(c: Call, act: () => Promise<unknown>) {
  try { return c.json(200, await act()); } catch (e) { if (e instanceof Refused) throw e; return c.json(e instanceof VoiceError ? 409 : 500, { error: said(e) }); }
}

// ---------- serving them ----------

/** Why a request's body was refused: the status to answer with. */
export class Refused extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

/** The route for a request, with its path's parts by name; null when no route has that method and path. */
export function match(routes: Route[], method: string, path: string): { route: Route; p: Record<string, string> } | null {
  for (const r of routes) {
    if (r.method !== method) continue;
    const m = r.re.exec(path);
    if (m) return { route: r, p: Object.fromEntries(r.names.map((n, i) => [n, m[i + 1]])) };
  }
  return null;
}

export const json = (res: ServerResponse, code: number, body: unknown) => {
  if (res.headersSent) return void res.end();
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', ...SAFE });
  res.end(wellFormedJson(body));
};

/** A request's body as JSON, up to `limit` characters. */
function readJson(req: IncomingMessage, limit: number): Promise<any> {
  return new Promise((resolve, reject) => {
    let s = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { s += chunk; if (s.length > limit) { reject(new Refused(413, 'That is too large.')); req.destroy(); } });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch { reject(new Refused(400, 'That is not JSON.')); } });
    req.on('error', reject);
  });
}

/**
 * Answers one API request through the router, for the Mac (`phone` null) or for a paired phone. On the phone listener a
 * route that isn't phone-allowed, a Mac-only one or one left unmarked, is refused with 403 and a plain line before it
 * runs; a write must come as JSON (a cross-site form can't send that without asking first), apart from the call's SDP
 * offer and the owner's recorded speech; and a body counts for nothing once its phone is cut off.
 */
export async function serveApi(d: Deps, req: IncomingMessage, res: ServerResponse, url: URL, caller: { phone: PhoneRow | null; alive(): boolean }, routes: Route[] = ROUTES) {
  const found = match(routes, req.method ?? 'GET', url.pathname);
  if (!found) return json(res, 404, { error: 'not found' });
  const { route: r, p } = found, phone = caller.phone;
  if (phone) {
    if (r.where !== 'phone') return json(res, 403, { error: `That stays on your Mac: ${r.where === 'mac' && r.why ? r.why : "it isn't open to phones."}` });
    if (r.method !== 'GET') {
      const type = String(req.headers['content-type'] ?? '');
      // a call's offer is SDP, or JSON for a call on ElevenLabs: the route says which it wants for which service
      const ok = r.raw === 'sdp' ? /^application\/(sdp|json)\s*(;|$)/i.test(type) : r.raw === 'audio' ? /^audio\//i.test(type) : /^application\/json\s*(;|$)/i.test(type);
      if (!ok) return json(res, 415, { error: r.raw === 'sdp' ? 'send the call offer as SDP' : r.raw === 'audio' ? 'send the recording as audio' : 'send JSON' });
    }
  }
  const c: Call = {
    req, res, url, p, phone,
    actor: phone ? `${ownerName()}, on ${phone.name}` : `${ownerName()}, on the dashboard`,
    asked: phone ? `${ownerName()}, on ${phone.name},` : ownerName(),
    alive: caller.alive,
    json: (code, b) => json(res, code, b),
    body: async (limit = phone ? 100_000 : 1_000_000) => {
      const b = await readJson(req, limit);
      // the sender was checked when the headers came: a phone cut off while its body was on its way does nothing with it
      if (!caller.alive()) throw new Refused(401, NOT_PAIRED);
      return b;
    },
  };
  try { await r.run(c, d); }
  catch (e) { json(res, e instanceof Refused ? e.status : 500, { error: said(e) }); }
}

