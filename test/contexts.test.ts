import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Contexts: Owner's sides of work. Each project belongs to one; a context scopes the ways of working Nova keeps, and its
// work hours (or his Focus switch) hold the other contexts' routine news for his next brief, while decisions and
// failures still reach him at once. With no contexts set, nothing changes.
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Push } = await import('../src/push.ts');
const { projectNotes, ways } = await import('../src/notes.ts');
const { novaTools } = await import('../src/tools.ts');
const { briefFacts } = await import('../src/automations.ts');
const { focusNow, heldBy, held, inHours, FOCUS_KEY } = await import('../src/contexts.ts');
const { Nova } = await import('../src/nova.ts');
const { fillOwner } = await import('../src/owner.ts');
const { loadRoles } = await import('../src/roles.ts');

const RIYADH = { days: ['sun', 'mon', 'tue', 'wed', 'thu'] as ('sun' | 'mon' | 'tue' | 'wed' | 'thu')[], start: '08:00', end: '16:00', tz: 'Asia/Riyadh' };
// Sunday 1 November 2026, 10:00 in Riyadh (07:00 UTC), and the Friday after at the same time
const SUNDAY_10 = Date.UTC(2026, 10, 1, 7, 0), FRIDAY_10 = Date.UTC(2026, 10, 6, 7, 0);

const base = (over: Record<string, unknown> = {}) => ({ novaAccount: 'personal', accounts: { personal: { label: 'Personal' } }, ...over });
function harness() {
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-contexts-'));
  const dir = mkdtempSync(join(tmpdir(), 'nova-contexts-repo-'));
  const h = new Harness(parseConfig(base({
    contexts: { malvern: { label: 'Malvern', hours: RIYADH }, code: { label: 'Sample Client' }, globex: { label: 'Globex' } },
    projects: {
      orbit: { label: 'orbit_app', path: dir, accounts: ['personal'], context: 'code' },
      globex: { label: 'globex.io', path: dir, accounts: ['personal'], context: 'globex' },
      mpost: { label: 'Malvern Post', path: dir, accounts: ['personal'], context: 'malvern' },
      loose: { path: dir, accounts: ['personal'] },
    },
  })), new Store(':memory:'));
  (h as any).tick = async () => {};
  return h;
}

/** A new Nova's brief is paused: what Focus holds, it holds for a brief that is coming. */
const resumeBrief = (h: ReturnType<typeof harness>) => h.automations.setPaused(h.automations.list().find(a => a.kind === 'brief')!.id, false);

test('the config: no contexts is fine; a project names a context that exists; hours need days and times on a real clock', () => {
  const dir = tmpdir();
  assert.deepEqual(parseConfig(base({ projects: { a: { path: dir, accounts: ['personal'] } } })).contexts, {});
  assert.throws(() => parseConfig(base({ projects: { a: { path: dir, accounts: ['personal'], context: 'nope' } } })), /project a: unknown context "nope"/);
  assert.throws(() => parseConfig(base({ contexts: { m: { label: 'M', hours: { ...RIYADH, start: '8am' } } }, projects: {} })), /write a time like 08:00/);
  assert.throws(() => parseConfig(base({ contexts: { m: { label: 'M', hours: { ...RIYADH, days: [] } } }, projects: {} })), /hours\.days/);
  assert.throws(() => parseConfig(base({ contexts: { m: { label: 'M', hours: { ...RIYADH, tz: 'Mars/Olympus' } } }, projects: {} })), /context m: unknown time zone "Mars\/Olympus"/);
  assert.throws(() => parseConfig(base({ contexts: { 'the code': { label: 'Sample Client' } }, projects: {} })), /context name "the code"/);
});

test('work hours hold on their own clock and days, including hours past midnight', () => {
  const at = (iso: string) => Date.parse(iso);
  // Riyadh is three hours ahead of UTC
  assert.equal(inHours(RIYADH, at('2026-11-01T04:59:00Z')), false, '07:59 in Riyadh');
  assert.equal(inHours(RIYADH, at('2026-11-01T05:00:00Z')), true, '08:00 in Riyadh');
  assert.equal(inHours(RIYADH, at('2026-11-01T12:59:00Z')), true, '15:59 in Riyadh');
  assert.equal(inHours(RIYADH, at('2026-11-01T13:00:00Z')), false, '16:00 in Riyadh');
  assert.equal(inHours(RIYADH, FRIDAY_10), false, 'a Friday');
  // a Friday night shift belongs to Friday, its early hours included
  const night = { days: ['fri'] as 'fri'[], start: '22:00', end: '02:00', tz: 'UTC' };
  assert.equal(inHours(night, at('2026-11-06T23:00:00Z')), true, 'Friday 23:00');
  assert.equal(inHours(night, at('2026-11-07T01:00:00Z')), true, 'Saturday 01:00, still Friday night');
  assert.equal(inHours(night, at('2026-11-07T23:00:00Z')), false, 'Saturday 23:00');
  assert.equal(inHours(night, at('2026-11-06T01:00:00Z')), false, "Friday 01:00 is Thursday night's");
  assert.equal(inHours({ ...night, end: '22:00' }, at('2026-11-06T22:00:00Z')), false, 'no hours when they start and end together');
});

test("Focus: a context's work hours, or Owner's switch on or off; it holds news about another context's project, never one with no context", () => {
  const h = harness();
  resumeBrief(h);
  assert.deepEqual(focusNow(h, SUNDAY_10), { context: 'malvern', label: 'Malvern', why: 'hours' });
  assert.equal(focusNow(h, FRIDAY_10), null);
  assert.deepEqual(heldBy(h, 'orbit', SUNDAY_10)?.context, 'malvern', "Sample Client's news waits during Malvern's hours");
  assert.equal(heldBy(h, 'mpost', SUNDAY_10), null, "Malvern's own news doesn't");
  assert.equal(heldBy(h, 'loose', SUNDAY_10), null, 'nor news about a project with no context');
  assert.equal(heldBy(h, 'orbit', FRIDAY_10), null, 'nothing waits outside the hours');
  h.store.setKv(FOCUS_KEY, 'code');
  assert.deepEqual(focusNow(h, FRIDAY_10), { context: 'code', label: 'Sample Client', why: 'switch' });
  assert.equal(heldBy(h, 'mpost', FRIDAY_10)?.context, 'code', 'the switch holds whatever the hours');
  h.store.setKv(FOCUS_KEY, 'off');
  assert.equal(focusNow(h, SUNDAY_10), null, 'off holds nothing, even in work hours');
  // with no contexts at all there is never Focus
  const bare = new Harness(parseConfig(base({ projects: { a: { path: tmpdir(), accounts: ['personal'] } } })), new Store(':memory:'));
  assert.equal(focusNow(bare, SUNDAY_10), null);
  assert.equal(heldBy(bare, 'a', SUNDAY_10), null);
});

test("with the brief paused, as a new Nova's is, heldBy holds nothing: no brief is coming to tell it; Focus still names the context, and Nova's turn hears the truth", () => {
  const h = harness();
  const nova = new Nova(h) as any;
  h.store.setKv(FOCUS_KEY, 'malvern');
  assert.equal(h.automations.briefPaused(), true, 'as seeded');
  assert.deepEqual(focusNow(h, FRIDAY_10)?.context, 'malvern');
  assert.equal(heldBy(h, 'orbit', FRIDAY_10), null);
  assert.equal(heldBy(h, 'globex', FRIDAY_10), null);
  assert.match(nova.now(), /focused on Malvern now \(they switched Focus on\), but their brief is paused, so nothing waits for it/);
  assert.doesNotMatch(nova.now(), /waits for their next brief/);
  // resumed, the same line about the same project is held, and the turn hears that
  resumeBrief(h);
  assert.equal(heldBy(h, 'orbit', FRIDAY_10)?.context, 'malvern');
  assert.match(nova.now(), /routine news waits for their next brief/);
  assert.doesNotMatch(nova.now(), /brief is paused/);
});

test("Nova's card and its [now] promise no run of an automation that is paused, and name each one that is", () => {
  const h = harness();
  const nova = new Nova(h) as any, card = fillOwner(loadRoles().get('nova')!.instructions);
  const line = (start: string) => { const i = card.indexOf(start); return card.slice(i, card.indexOf('\n', i)); };
  assert.match(line('Improving yourself: '), /^Improving yourself: while the automations for it are running \(\[now\] names any that are paused\), every night plain code/);
  assert.match(line('Briefs: at 09:00'), /^Briefs: at 09:00 and 21:00 .* time, when that automation is running, a message ends with `\[brief\]`/);
  assert.match(nova.now(), /Paused until Owner resumes them in Settings, under Automations, so they run nothing: AI engineering newsletter; Nova's brief; Nova improving itself; Nova's evaluation\./);
  resumeBrief(h);
  assert.match(nova.now(), /so they run nothing: AI engineering newsletter; Nova improving itself; Nova's evaluation\./);
  for (const a of h.automations.list()) h.automations.setPaused(a.id, false);
  assert.doesNotMatch(nova.now(), /Paused until/);
  // an automation of the person's own, paused, is theirs to know about
  const own = h.automations.create({ name: 'My digest', prompt: 'p', times: ['08:00'] });
  h.automations.setPaused(own.id, true);
  assert.doesNotMatch(nova.now(), /Paused until/);
});

test("ways of working by context: a rule for Sample Client reaches orbit_app's experts and leads, not Globex's; one for everywhere reaches both", async () => {
  const h = harness();
  h.store.addWay({ kind: 'rule', text: 'Ask before adding a dependency.', project: null, words: 'w', chat_id: null });
  h.store.addWay({ kind: 'rule', text: 'Pull requests go into develop.', project: null, context: 'code', words: 'w', chat_id: null });
  h.store.addWay({ kind: 'habit', text: 'Use pnpm.', project: 'globex', words: 'w', chat_id: null });
  const text = (p?: string) => ways(h, p).join('\n');
  assert.match(text('orbit'), /Ask before adding a dependency\./);
  assert.match(text('orbit'), /Pull requests go into develop\./);
  assert.doesNotMatch(text('orbit'), /pnpm/);
  assert.match(text('globex'), /Ask before adding a dependency\./);
  assert.match(text('globex'), /Use pnpm\./);
  assert.doesNotMatch(text('globex'), /develop/, "Sample Client's rule doesn't steer Globex");
  assert.doesNotMatch(text('loose'), /develop|pnpm/);
  // Nova sees them all, each with where it holds
  assert.match(text(), /Pull requests go into develop\. \(in Sample Client\)/);
  assert.match(text(), /Use pnpm\. \(on globex\.io\)/);
  // an expert's starting notes carry its project's ways
  assert.match(projectNotes(h, 'orbit'), /Pull requests go into develop\./);
  assert.doesNotMatch(projectNotes(h, 'globex'), /develop/);
  assert.equal(h.projectNotes('orbit'), projectNotes(h, 'orbit'), 'what an expert starts with');
});

test('Nova notes a way for one context with remember, never for a project and a context at once, nor for one that is not there', async () => {
  const h = harness();
  const said = 'In Sample Client, pull requests always go into develop.';
  const chat = h.store.say('ziad', said);
  const tools = novaTools(h, { said: () => [{ id: chat, text: said }] });
  const call = async (a: object) => { const r: any = await tools.find(t => t.name === 'remember')!.handler(a as any, {}); return { text: r.content[0].text as string, error: !!r.isError }; };
  const both = await call({ kind: 'rule', text: 'Pull requests go into develop.', project: 'orbit', context: 'code', owner_said: said });
  assert.match(both.text, /give the project or the context, not both/);
  assert.match((await call({ kind: 'rule', text: 'x', context: 'nope', owner_said: said })).text, /no context called nope/);
  const ok = await call({ kind: 'rule', text: 'Pull requests go into develop.', context: 'code', owner_said: said });
  assert.equal(ok.error, false, ok.text);
  const [w] = h.store.ways();
  assert.deepEqual([w.text, w.project, w.context], ['Pull requests go into develop.', null, 'code']);
  assert.equal(h.store.all<any>("SELECT text FROM chat WHERE who = 'system'").at(-1).text, 'Noted how you work: Pull requests go into develop. (in Sample Client)');
  assert.match((await call({ kind: 'rule', text: 'Pull requests go into develop.', context: 'code', owner_said: said })).text, /Already noted as rule #/);
});

test("Owner's phone during Focus: a watcher's answer about another context waits for the brief; a failure there and an approval come at once", async () => {
  const h = harness();
  resumeBrief(h);
  h.store.setKv(FOCUS_KEY, 'malvern');
  const push = new Push(h);
  push.gather = 10;
  const sent: { title: string; body: string }[] = [];
  push.send = async n => { sent.push({ title: n.title, body: n.body }); return 1; };
  h.store.run('INSERT INTO push_subs (phone_id, endpoint, p256dh, auth, at) VALUES (1, ?, ?, ?, ?)', 'https://web.push.apple.com/x', 'k', 'a', Date.now());
  const job = h.store.createJob({ project: 'orbit', account: 'personal', lead: 'orbit/lead.personal', title: 'Fix the login', brief: { goal: 'g', done_when: [] }, kind: 'team' });
  push.watch();
  const settle = () => new Promise(r => setTimeout(r, 60));
  await settle();

  const theirs = h.store.say('watcher', 'orbit_app git watcher: #12 merged, as you asked.', { project: 'orbit' });
  const ours = h.store.say('watcher', 'Malvern Post git watcher: #3 is green.', { project: 'mpost' });
  h.store.updateJob(job, { status: 'failed' });
  const a = h.approvals.request({ agent: 'orbit/job1/builder', tool: 'Bash', input: { command: 'npm publish' }, reason: 'publishes a package' });
  await settle();
  const titles = sent.map(n => n.title);
  assert.ok(!titles.some(t => /orbit_app git watcher/.test(t)), "Sample Client's routine answer waits");
  assert.ok(titles.includes('Malvern Post git watcher'), "Malvern's own answer comes");
  assert.ok(titles.includes(`Job ${job} failed`), 'a failure comes at once, whatever the context');
  assert.ok(titles.includes(`Approval #${a.id} needs you`), 'so does a decision');
  assert.deepEqual(held(h).map(x => [x.id, x.focus]), [[theirs, 'Malvern']], 'the held answer is kept for the brief');
  assert.notEqual(theirs, ours);

  // the brief says who he was focused on and what waited, each project with its context
  const facts = briefFacts(h, 0);
  assert.match(facts, /Focus: Owner is focused on Malvern \(they switched it on\), so the other contexts' routine news waits for this brief\. Group the brief by context\./);
  assert.match(facts, /Held from Owner's phone during Focus:\n- orbit_app, held while Owner focused on Malvern: orbit_app git watcher: #12 merged, as you asked\./);
  assert.match(facts, /orbit_app \(Sample Client\) job \d+ "Fix the login"/);
  assert.doesNotMatch(briefFacts(h, Date.now() + 1000), /Held from Owner's phone/, 'only what was held since the last brief');
});

test('with no contexts, the brief and the phone are as before: no Focus line, and a watcher is never held', async () => {
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-contexts-'));
  const h = new Harness(parseConfig(base({ projects: { a: { label: 'A', path: tmpdir(), accounts: ['personal'] } } })), new Store(':memory:'));
  assert.doesNotMatch(briefFacts(h, 0), /Focus/);
  const push = new Push(h);
  push.gather = 10;
  const sent: string[] = [];
  push.send = async n => { sent.push(n.title); return 1; };
  h.store.run('INSERT INTO push_subs (phone_id, endpoint, p256dh, auth, at) VALUES (1, ?, ?, ?, ?)', 'https://web.push.apple.com/x', 'k', 'a', Date.now());
  push.watch();
  await new Promise(r => setTimeout(r, 30));
  h.store.say('watcher', 'A git watcher: #1 merged.', { project: 'a' });
  await new Promise(r => setTimeout(r, 60));
  assert.deepEqual(sent, ['A git watcher']);
  assert.deepEqual(held(h), []);
});
