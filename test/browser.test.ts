import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

const home = mkdtempSync(join(tmpdir(), 'nova-browser-test-'));
process.env.NOVA_HOME = home;

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Browser, BROWSER_ROLES } = await import('../src/browser.ts');
const { browserTools } = await import('../src/tools.ts');

const harness = () => new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: {} }), new Store(':memory:'));
const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c;

test('the bridge sends each command to Nova.app and routes its answer back; with no app, it fails at once', async () => {
  const b = new Browser();
  await assert.rejects(b.command({ action: 'snapshot', owner: 'x', label: 'x' }), code('browser_host_unavailable'), 'no app open: no hanging');
  const sent: any[] = [];
  const host = { send: (c: any) => { sent.push(c); }, close: () => {} };
  b.attach(host);
  assert.equal(b.available, true);

  const snap = b.command({ action: 'snapshot', owner: 'demo/job1/test', label: 'Demo #1 · tester' });
  assert.deepEqual([sent[0].action, sent[0].owner, typeof sent[0].id], ['snapshot', 'demo/job1/test', 'string']);
  assert.equal(b.result({ id: 'nobody-asked', ok: true }), false, 'an answer no command waits for is ignored');
  b.result({ id: sent[0].id, ok: true, data: { snapshot: 'button "Go" @e1' }, tabs: [{ id: 't1', owner: 'demo/job1/test', label: 'Demo #1 · tester', url: 'http://localhost:3000/', title: 'Demo', active: true }] });
  assert.deepEqual(await snap, { snapshot: 'button "Go" @e1' });
  assert.equal(b.tabs[0].id, 't1', "the app's tabs as of its last answer");

  const click = b.command({ action: 'click', owner: 'x', label: 'x', element: '@e9' });
  b.result({ id: sent[1].id, ok: false, code: 'browser_stale_ref', message: '@e9 is not on the page any more' });
  await assert.rejects(click, code('browser_stale_ref'), "the app's error code comes through");

  const waiting = b.command({ action: 'wait', owner: 'x', label: 'x' });
  b.detach(host);
  await assert.rejects(waiting, code('browser_host_unavailable'), 'the app quitting fails what was waiting on it');

  b.attach(host);
  const newer = { send: (c: any) => { sent.push(c); }, close: () => {} };
  const orphan = b.command({ action: 'snapshot', owner: 'x', label: 'x' });
  b.attach(newer);
  await assert.rejects(orphan, code('browser_host_unavailable'), 'a newer app connection replaces the old one');
  await assert.rejects(b.command({ action: 'snapshot', owner: 'x', label: 'x' }, 30), code('browser_timeout'), 'and no answer at all times out');
});

test("the browser tool: web pages only, Owner's fields refused, stale handles explained, screenshots shown and kept", async () => {
  const h = harness();
  const sent: any[] = [];
  let answer: (c: any) => Record<string, unknown> = () => ({ ok: true, data: {} });
  const host = { send: (c: any) => { sent.push(c); queueMicrotask(() => h.browser.result({ id: c.id, ...answer(c) })); }, close: () => {} };
  h.browser.attach(host);
  const [browser] = browserTools(h, { address: 'demo/job3/test', label: 'Demo #3 · tester' });
  const call = async (a: Record<string, unknown>) => (await browser.handler(a as any, {})) as { content: any[]; isError?: boolean };

  for (const url of ['file:///etc/passwd', 'javascript:alert(document.cookie)', 'about:blank', 'example.com']) {
    const r = await call({ action: 'goto', url });
    assert.ok(r.isError, url);
    assert.match(r.content[0].text, /^browser_bad_url/, url);
  }
  assert.equal(sent.length, 0, 'none of those reached the browser');

  answer = () => ({ ok: true, data: { tab: 't2', url: 'http://localhost:3000/', title: 'Demo' } });
  const went = await call({ action: 'goto', url: 'http://localhost:3000' });
  assert.deepEqual([sent[0].action, sent[0].url, sent[0].owner, sent[0].label], ['goto', 'http://localhost:3000/', 'demo/job3/test', 'Demo #3 · tester'], "it acts as this agent, in its own tabs");
  assert.match(went.content[0].text, /Now at tab t2 · Demo — http:\/\/localhost:3000\/\. If the page changed, take a new snapshot/);

  answer = () => ({ ok: true, data: { url: 'http://localhost:3000/', title: 'Demo', snapshot: 'heading "Sign in" [level=1]\ntextbox "Email" @e1\ntextbox "Password" @e2 [password or payment: Owner fills it]\nbutton "Continue" @e3' } });
  assert.match((await call({ action: 'snapshot' })).content[0].text, /textbox "Email" @e1[\s\S]*Handles last until the page changes/);

  answer = () => ({ ok: false, code: 'browser_field_is_owners', message: 'that is a password or payment field: Owner fills those in himself' });
  const pw = await call({ action: 'fill', element: '@e2', value: 'hunter2' });
  assert.ok(pw.isError);
  assert.match(pw.content[0].text, /^browser_field_is_owners: that is a password or payment field/);

  answer = () => ({ ok: false, code: 'browser_stale_ref', message: '@e3 is not on the page any more' });
  assert.match((await call({ action: 'click', element: '@e3' })).content[0].text, /Take a new snapshot and use its handles\.$/);
  assert.match((await call({ action: 'click' })).content[0].text, /^browser_stale_ref: click needs an element handle/, 'a click needs a handle');

  const image = Buffer.from('not really a jpeg').toString('base64');
  answer = () => ({ ok: true, data: { tab: 't2', url: 'http://localhost:3000/', title: 'Demo', image, mime: 'image/jpeg', width: 800, height: 600 } });
  const shot = await call({ action: 'screenshot' });
  assert.deepEqual([shot.content[1].type, shot.content[1].data, shot.content[1].mimeType], ['image', image, 'image/jpeg'], 'the agent sees the image');
  const file = /saved as (\S+\.jpg)/.exec(shot.content[0].text)![1];
  assert.ok(file.startsWith(join(home, 'browser', 'shots')));
  assert.equal(readFileSync(file).toString(), 'not really a jpeg', 'and it is kept for Owner');

  answer = c => ({ ok: true, data: { met: true, waitedMs: 120 } });
  await call({ action: 'wait', text: 'Welcome', timeout_ms: 999_999 });
  assert.equal(sent.at(-1).timeoutMs, 60_000, 'a wait is capped at a minute');

  h.browser.detach(host);
  const off = await call({ action: 'snapshot' });
  assert.ok(off.isError);
  assert.match(off.content[0].text, /^browser_host_unavailable: the Nova browser lives in Nova\.app, which is not open right now/);
});

test("the page script never types into password or payment fields, on any site", () => {
  const sandbox: Record<string, unknown> = {};
  runInNewContext(readFileSync(new URL('../web/browser-agent.js', import.meta.url), 'utf8'), sandbox);
  const owners = (sandbox.__novaAgent as { ownersFieldAttrs: (a: Record<string, string | undefined>) => boolean }).ownersFieldAttrs;
  for (const a of [{ type: 'password' }, { type: 'PASSWORD' }, { autocomplete: 'cc-number' }, { autocomplete: 'section-pay cc-exp' }, { autocomplete: 'current-password' }, { autocomplete: 'one-time-code' }, { name: 'cardNumber' }, { id: 'card-number' }, { label: 'CVV' }, { placeholder: 'Security code' }, { name: 'iban' }, { label: 'PIN' }, { name: 'passcode' }]) {
    assert.equal(owners(a), true, JSON.stringify(a));
  }
  for (const a of [{ type: 'email', name: 'email' }, { type: 'search', placeholder: 'Search' }, { name: 'first_name' }, { label: 'Company' }, { name: 'spinner' }, { label: 'Shipping address' }]) {
    assert.equal(owners(a), false, JSON.stringify(a));
  }
});

test('the expert and the critic, who check a change in a running app, get the browser; the scout, Nova and the roles that are gone do not', () => {
  for (const r of ['expert', 'critic']) assert.ok(BROWSER_ROLES.has(r), r);
  // and none of the roles that are gone: team mode's, the tester, the builder and the reviewer
  for (const r of ['scout', 'watcher', 'nova', 'lookup', 'errand', 'lead', 'reviewer', 'researcher', 'writer', 'operator', 'hands', 'tester', 'builder']) assert.ok(!BROWSER_ROLES.has(r), r);
});

test("agents' tabs never show Nova's own dashboard: no goto there, and a tab that lands there closes unseen", async () => {
  const h = harness();
  const port = h.cfg.port;
  const sent: any[] = [];
  let answer: (c: any) => Record<string, unknown> = () => ({ ok: true, data: {} });
  h.browser.attach({ send: (c: any) => { sent.push(c); queueMicrotask(() => h.browser.result({ id: c.id, ...answer(c) })); }, close: () => {} });
  const [browser] = browserTools(h, { address: 'demo/job4/test', label: 'Demo #4 · tester' });
  const call = async (a: Record<string, unknown>) => (await browser.handler(a as any, {})) as { content: any[]; isError?: boolean };

  for (const url of [`http://127.0.0.1:${port}/`, `http://localhost:${port}/#approvals`, `http://127.0.0.1:0${port}/api/state`]) {
    const r = await call({ action: 'goto', url });
    assert.ok(r.isError, url);
    assert.match(r.content[0].text, /^browser_bad_url: that is Nova's own dashboard, which only Owner uses/, url);
  }
  assert.equal((await call({ action: 'tab_create', url: `http://localhost:${port}/` })).isError, true);
  assert.equal(sent.length, 0, 'none of those reached the browser');

  // a page that redirects there, or a link clicked into it
  answer = c => c.action === 'tab_close' ? { ok: true, data: {} } : { ok: true, data: { tab: 't7', url: `http://127.0.0.1:${port}/`, title: 'Nova', snapshot: 'button "Approve" @e1' } };
  const r = await call({ action: 'goto', url: 'https://example.com/out' });
  assert.ok(r.isError);
  assert.match(r.content[0].text, /The tab that reached it was closed\./);
  assert.ok(!JSON.stringify(r.content).includes('Approve'), 'nothing of the page is shown');
  assert.deepEqual([sent.at(-1).action, sent.at(-1).tab, sent.at(-1).owner], ['tab_close', 't7', 'demo/job4/test']);
});

test("nor the page Owner's phones use, while the phone listener is on", async () => {
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: {}, phone: { port: 4748 } }), new Store(':memory:'));
  const sent: any[] = [];
  h.browser.attach({ send: (c: any) => { sent.push(c); queueMicrotask(() => h.browser.result({ id: c.id, ok: true, data: c.action === 'tab_close' ? {} : { tab: 't2', url: 'http://localhost:4748/#pair=ABCD2345', title: 'Nova' } })); }, close: () => {} });
  const [browser] = browserTools(h, { address: 'demo/job4/test', label: 'Demo #4 · tester' });
  const call = async (a: Record<string, unknown>) => (await browser.handler(a as any, {})) as { content: any[]; isError?: boolean };

  for (const a of [{ action: 'goto', url: 'http://127.0.0.1:4748/' }, { action: 'tab_create', url: 'https://localhost:4748/#pair=ABCD2345' }]) {
    const r = await call(a);
    assert.ok(r.isError, a.url);
    assert.match(r.content[0].text, /^browser_bad_url: that is where Owner's phones reach Nova, which only their phones use/, a.url);
  }
  assert.equal(sent.length, 0, 'none of those reached the browser');
  // a page that sends the tab there: it closes, and says why
  const r = await call({ action: 'goto', url: 'https://example.com/out' });
  assert.match(r.content[0].text, /^browser_bad_url: that is where Owner's phones reach Nova.* The tab that reached it was closed\./);
  assert.deepEqual([sent.at(-1).action, sent.at(-1).tab], ['tab_close', 't2']);
});

test("a dashboard tab closes even when the answer doesn't say which tab, or only the tab list shows it", async () => {
  const h = harness();
  const port = h.cfg.port;
  const sent: any[] = [];
  let answer: (c: any) => Record<string, unknown> = () => ({ ok: true, data: {} });
  h.browser.attach({ send: (c: any) => { sent.push(c); queueMicrotask(() => h.browser.result({ id: c.id, ...answer(c) })); }, close: () => {} });
  const [browser] = browserTools(h, { address: 'demo/job5/test', label: 'Demo #5 · tester' });
  const call = async (a: Record<string, unknown>) => (await browser.handler(a as any, {})) as { content: any[]; isError?: boolean };

  // the answer names no tab: the agent's current tab is the one closed
  answer = c => c.action === 'tab_close' ? { ok: true, data: {} } : { ok: true, data: { url: `http://localhost:${port}/`, title: 'Nova', snapshot: 'button "Approve" @e1' } };
  const r = await call({ action: 'snapshot' });
  assert.ok(r.isError);
  assert.ok(!JSON.stringify(r.content).includes('Approve'));
  assert.deepEqual([sent.at(-1).action, 'tab' in sent.at(-1)], ['tab_close', false]);

  // the answer is from another page, but the app's tab list shows one of this agent's tabs on the dashboard
  answer = c => c.action === 'tab_close' ? { ok: true, data: {} }
    : { ok: true, data: { tab: 't1', url: 'https://example.com/', title: 'Example' }, tabs: [{ id: 't1', owner: 'demo/job5/test', label: 'x', url: 'https://example.com/', title: 'Example', active: true }, { id: 't2', owner: 'demo/job5/test', label: 'x', url: `http://127.0.0.1:${port}/`, title: 'Nova', active: false }, { id: 't3', owner: 'you', label: 'you', url: `http://127.0.0.1:${port}/`, title: 'Nova', active: false }] };
  const r2 = await call({ action: 'goto', url: 'https://example.com/' });
  assert.ok(r2.isError);
  assert.deepEqual([sent.at(-1).action, sent.at(-1).tab], ['tab_close', 't2'], "the agent's dashboard tab closes; Owner's own stays");
  assert.equal(sent.filter(c => c.action === 'tab_close' && c.tab === 't3').length, 0);
});
