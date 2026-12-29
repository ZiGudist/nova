// The Automations and Newsletter pages on a new Nova: a real Nova (no agents) serves them, and the dashboard's own scripts
// draw them. Automations says what a run costs, shows the four automations paused, and its Resume reaches the server. The
// Newsletter says it is paused and promises no edition at its times until it is resumed.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { click, Doc, El } from './page-dom.ts';

process.env.NOVA_NO_AGENTS = '1';
const home = mkdtempSync(join(tmpdir(), 'nova-automations-page-'));
process.env.NOVA_HOME = home;
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { loadToken, startServer } = await import('../src/server.ts');

const port = await new Promise<number>(resolve => { const s: Server = createServer().listen(0, '127.0.0.1', () => { const n = (s.address() as any).port; s.close(() => resolve(n)); }); });
const h = new Harness(parseConfig({ port, novaAccount: 'personal', accounts: { personal: { label: 'Personal' } }, timeZone: 'UTC', projects: {} }), new Store(':memory:'));
const server = startServer(h, { status: () => 'idle', thinking: false, live: null } as any, {} as any, port);
await new Promise(resolve => server.once('listening', resolve));
after(() => { server.close(); server.closeAllConnections(); });

const doc = new Doc();
// the scripts find their elements by id as the page's HTML has them: here each is made on first ask
doc.autoIds = true;
const meta = doc.createElement('meta'); meta.setAttribute('name', 'nova-token'); meta.content = loadToken(home); doc.documentElement.prepend(meta);
const sandbox: Record<string, any> = {
  document: doc, console, performance, setTimeout: (f: () => void, ms?: number) => { const t = setTimeout(f, ms); t.unref(); return t; }, clearTimeout, requestAnimationFrame: () => 0, innerWidth: 1400,
  location: { search: '', pathname: '/', hash: '' }, history: { replaceState() {} }, matchMedia: () => ({ matches: true }), localStorage: { getItem: () => null, setItem: () => {} },
  fetch: (path: string, opts?: RequestInit) => fetch(`http://127.0.0.1:${port}${path}`, opts),
};
sandbox.window = sandbox;
createContext(sandbox);
const load = (f: string) => runInContext(readFileSync(new URL(`../web/app/${f}`, import.meta.url), 'utf8'), sandbox, { filename: f });
load('core.js'); load('rich.js'); load('model.js');
runInContext(`'use strict'; function render() {} function go() {} var actOpen = null, actKind = null; const goNeeds = () => {}; const dockVisible = () => true; function refresh() {} function linkChips() { return null; } function wide() { return true; }`, sandbox, { filename: 'stubs.js' });
load('dock.js'); load('settings.js'); load('news.js');
const run = (code: string) => runInContext(code, sandbox);
// a card's star is an SVG, which this small document refuses; test/news-page.test.ts draws it
run("S = { timeZone: 'UTC' }; starButton = () => el('button')");
const pane = () => doc.getElementById('paneAuto') as El;
/** Each automation's name and whether its card says it is paused. */
const cards = () => pane().querySelectorAll('.card').map(c => [c.querySelector('h2')!.textContent, c.querySelectorAll('.pill').some(p => p.textContent === 'paused')]);
/** The Newsletter page as the server has it now: the line under its title, and its list. */
const newsletter = async () => {
  await run('loadNews()');
  run('renderNews()');
  return { line: (doc.getElementById('newsSub') as El).textContent, list: (doc.getElementById('newsList') as El).textContent };
};
const settle = async (ok: () => unknown, what: string) => { for (const t0 = Date.now(); Date.now() - t0 < 10_000; await new Promise(r => setTimeout(r, 20))) if (ok()) return; assert.fail(`timed out waiting for ${what}`); };

await run('loadAutos()');
run("settingsTab = 'auto'; renderAutos()");

test("the Automations page says each run uses the person's Claude usage or spends on their API key, beside what it says of when runs happen", () => {
  const notes = pane().children.filter(c => c.tagName === 'P').map(p => p.textContent).join('\n');
  assert.match(notes, /^Each run uses your Claude usage or spends on your API key\b.*\nAutomations run while Nova is running/m);
});

test("a new Nova's Newsletter page says it is paused and how to get an edition, and promises none at its times", async () => {
  const { line, list } = await newsletter();
  assert.equal(line, 'What is new in Claude Code and AI engineering. The newsletter is paused: press Run now, or resume it in Automations.');
  assert.match(list, /Nothing new yet\./);
  assert.doesNotMatch(line + list, /12:00|20:00|twice a day|wait for/);
});

test('the Automations page shows a new Nova\'s four automations paused, and its Resume resumes one on the server, leaving the others', async () => {
  assert.deepEqual(cards().slice(0, 4), [['AI engineering newsletter', true], ["Nova's brief", true], ['Nova improving itself', true], ["Nova's evaluation", true]]);
  const digest = pane().querySelectorAll('.card')[0];
  assert.match(digest.querySelector('.meta')!.textContent, /· paused$/);
  click(digest.querySelectorAll('button').find(b => b.textContent === 'Resume')!);
  await settle(() => cards()[0][1] === false, 'its card to stop saying paused');
  assert.deepEqual(h.automations.list().map(a => [a.kind, a.paused]), [['digest', 0], ['brief', 1], ['improve', 1], ['evaluate', 1]]);
  assert.match(pane().querySelectorAll('.card')[0].querySelector('.meta')!.textContent, /· next /);
});

test('once resumed, the Newsletter page says what it always said of a running newsletter', async () => {
  const { line, list } = await newsletter();
  assert.equal(line, 'What is new in Claude Code and AI engineering, twice a day: 12:00 and 20:00 UTC time.');
  assert.match(list, /Nothing new yet\. Run now, or wait for 12:00 or 20:00 UTC time\./);
});

test('an edition from Run now on a paused newsletter still says it is paused; resumed, it says when editions come', async () => {
  const digest = h.automations.list().find(a => a.kind === 'digest')!;
  h.automations.setPaused(digest.id, true);
  h.automations.runAgent = async () => ({ sessionId: 's', text: '', isError: false, usageLimited: false, costUsd: 0, structured: { cards: [{ title: 'A tip', category: 'claude-code tip', summary: 's', body: 'b', why_it_matters: 'w', links: [{ url: 'https://example.com/a', label: 'l' }], source: 'HN' }] } });
  click((doc.getElementById('newsActs') as El).querySelectorAll('button').find(b => b.textContent === 'Run now')!);
  await settle(() => h.automations.summary().edition, 'the edition');
  assert.match((await newsletter()).line, /^This edition: .+ · 1 new card\. The newsletter is paused: press Run now, or resume it in Automations\.$/);
  h.automations.setPaused(digest.id, false);
  assert.match((await newsletter()).line, /^This edition: .+ · 1 new card\. Editions come at 12:00 and 20:00\.$/);
});

test("Run now works again after its post returns, whether a run started, or it couldn't start and says why, or the post failed", async () => {
  const toasts = () => (doc.getElementById('toasts') as El).textContent;
  const button = () => (doc.getElementById('newsActs') as El).querySelectorAll('button').find(b => b.textContent === 'Run now')!;
  await newsletter();
  h.automations.runAgent = async () => ({ sessionId: 's', text: 'it failed', isError: true, usageLimited: false, costUsd: 0, structured: null });

  // a run starts, and fails later: the press is over when its post returns
  click(button());
  assert.equal(button().disabled, true, 'held while the post is out');
  await settle(() => !button().disabled, 'the button back');
  assert.match(toasts(), /The scout is reading/);
  // its toast promised cards: the page says what came of it, and says no more once a later run works
  await settle(() => h.automations.summary().failed, 'the run to fail');
  assert.match((await newsletter()).line, /\. The last run failed: it failed$/);

  // the run's error is the account's, with a command in it: said whole, as the line's plain text
  h.automations.runAgent = async () => ({ sessionId: 's', text: 'Personal is not signed in. Open your own terminal app, outside Nova, and run `claude`. Sign in there, then press Check sign-in in Nova\'s Settings, under Projects & accounts.', plain: true, isError: true, usageLimited: false, costUsd: 0, structured: null });
  click(button());
  await settle(() => /not signed in/.test(h.automations.summary().failed ?? ''), 'that run to fail');
  assert.match((await newsletter()).line, /The last run failed: Personal is not signed in\. Open your own terminal app, outside Nova, and run claude\. Sign in there, then press Check sign-in in Nova's Settings, under Projects & accounts\.$/);

  // it can't start: the account has no room for it, and the person hears that, not that cards are coming
  await settle(() => !h.automations.list().some(a => h.automations.isRunning(a.id)), 'the run to end');
  h.accounts.save('personal', { fiveHour: null, sevenDay: null, fiveHourResets: null, sevenDayResets: null, status: 'rejected', at: Date.now() });
  click(button());
  await settle(() => /Could not start it/.test(toasts()) && !button().disabled, 'the reason, and the button back');
  assert.match(toasts(), /Personal is at its usage limit/);
  assert.equal(h.automations.runs(1)[0].status, 'skipped', 'on record, as before');
  h.accounts.save('personal', { fiveHour: null, sevenDay: null, fiveHourResets: null, sevenDayResets: null, status: 'allowed', at: Date.now() });

  // the post itself fails
  run('NEWS.digestId = 999999');
  click(button());
  await settle(() => /no such automation/.test(toasts()) && !button().disabled, 'the failure, and the button back');
  await run('loadNews()');

  h.automations.runAgent = async () => ({ sessionId: 's', text: '', isError: false, usageLimited: false, costUsd: 0, structured: { cards: [] } });
  click(button());
  await settle(() => !h.automations.summary().failed && !button().disabled, 'a later run to work');
  assert.doesNotMatch((await newsletter()).line, /failed/);
});

test("web/index.html's first paint of the Newsletter names what it is, and promises no time an edition comes", () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const sub = /<div class="sub" id="newsSub">([^<]*)<\/div>/.exec(html);
  assert.equal(sub?.[1], "What's new in Claude Code and AI engineering.");
});
