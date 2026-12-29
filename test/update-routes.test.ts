// The update's routes (src/api.ts): Update, Update now, Cancel and Roll back answer only the dashboard's token or a
// paired phone's, and only for main's head as Nova reads it from GitHub or a release Nova keeps: never a path, never
// another commit, never anything else a request names. The panel's view rides in /api/state on both listeners.
import { after, test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeTools, newFake, novaTarball, sha } from './update-fixture.ts';

const home = mkdtempSync(join(tmpdir(), 'nova-update-routes-'));
process.env.NOVA_HOME = home;
const checkout = mkdtempSync(join(tmpdir(), 'nova-update-routes-checkout-'));
for (const d of ['src', 'node_modules']) mkdirSync(join(checkout, d));
writeFileSync(join(checkout, 'package-lock.json'), '{}');
const configPath = join(checkout, 'nova.config.json');
process.env.NOVA_CONFIG = configPath;

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Nova } = await import('../src/nova.ts');
const { Settings } = await import('../src/settings.ts');
const { loadToken, startServer } = await import('../src/server.ts');
const { Phones, startPhoneServer } = await import('../src/phone.ts');
const { SelfUpdate } = await import('../src/selfupdate.ts');
const R = await import('../src/releases.ts');

const [port, phonePort] = await new Promise<number[]>(resolve => {
  const a: Server = createServer().listen(0, '127.0.0.1', () => {
    const b: Server = createServer().listen(0, '127.0.0.1', () => {
      const ports = [(a.address() as any).port, (b.address() as any).port];
      a.close(() => b.close(() => resolve(ports)));
    });
  });
});
const raw = { port, novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: { nova: { path: checkout, repo: 'owner/nova', accounts: ['personal'] } }, phone: { port: phonePort, hosts: [] } };
writeFileSync(configPath, JSON.stringify(raw));
const h = new Harness(parseConfig(structuredClone(raw)), new Store(':memory:'));
(h as any).tick = async () => {};
const nova = new Nova(h);
const settings = new Settings(h);
const phones = new Phones(h.store);
const HEAD = sha('1');
const fake = newFake(HEAD);
fake.releases.set(HEAD, { tarball: novaTarball(HEAD, { 'package.json': '{}', 'package-lock.json': '{}', 'src/main.ts': '//', 'src/db.ts': '' }) });
const self = new SelfUpdate(h, checkout);
self.tools = fakeTools(fake);
self.trial = async () => {};
self.startedByApp = () => true;
let exits = 0;
self.exit = () => { exits++; };
const main = startServer(h, nova, settings, port, undefined, phones, self);
const phoneServer = startPhoneServer(h, nova, phones, phonePort, { settings, self });
await Promise.all([main, phoneServer].map(s => new Promise(resolve => s.once('listening', resolve))));
after(() => { self.stop(); main.close(); phoneServer.close(); main.closeAllConnections(); phoneServer.closeAllConnections(); });
const mainToken = loadToken(home);
const M = `http://127.0.0.1:${port}`, P = `http://127.0.0.1:${phonePort}`;
const json = { 'content-type': 'application/json' };
const post = (base: string, path: string, headers: Record<string, string>, body: unknown) => fetch(base + path, { method: 'POST', headers: { ...json, ...headers }, body: JSON.stringify(body) });
const paired = async (name: string) => {
  const { code } = await (await fetch(M + '/api/phones/pair', { method: 'POST', headers: { 'x-nova-token': mainToken } })).json();
  return (await (await post(P, '/api/pair', {}, { code, name })).json()).token as string;
};

test('attack 5: without the dashboard\'s token or a paired phone\'s, every update route is refused before it runs', async () => {
  const calls = fake.calls.length;
  for (const [method, path] of [['GET', '/api/update'], ['POST', '/api/update/check'], ['POST', '/api/update'], ['POST', '/api/update/cancel'], ['POST', '/api/releases/rollback']]) {
    for (const [base, headers] of [[M, {}], [M, { 'x-nova-token': 'nope' }], [P, {}], [P, { authorization: 'Bearer nvp_' + 'x'.repeat(43) }], [P, { 'x-nova-token': mainToken }]] as const) {
      const r = await fetch(base + path, { method, headers: { ...json, ...headers }, ...(method === 'POST' ? { body: JSON.stringify({ sha: HEAD, now: true }) } : {}) });
      assert.equal(r.status, 401, `${method} ${path} on ${base === M ? 'the Mac' : 'the phone'} with ${JSON.stringify(headers)}`);
    }
  }
  assert.equal(fake.calls.length, calls, 'nothing reached GitHub');
  assert.equal(self.view().job, null);
});

test('attack 5: a request that names anything but main\'s head as Nova reads it, or a kept release, is refused, and nothing is built', async () => {
  const mac = { 'x-nova-token': mainToken };
  const refused = async (path: string, body: unknown, status: number, why: RegExp) => {
    const r = await post(M, path, mac, body);
    const b = await r.json();
    assert.equal(r.status, status, `${path} ${JSON.stringify(body)}: ${b.error}`);
    assert.match(b.error, why);
  };
  await refused('/api/update', { sha: '../../../tmp/evil' }, 400, /Say which commit/);
  await refused('/api/update', { path: '/tmp/evil' }, 400, /path isn't something an update takes/);
  await refused('/api/update', { sha: HEAD, path: '/tmp/evil' }, 400, /path isn't something an update takes/);
  await refused('/api/update', { sha: HEAD, dir: '/tmp/evil', now: true }, 400, /dir isn't something an update takes/);
  await refused('/api/update', { sha: sha('9') }, 409, /^main moved to 1111111 since you looked/);
  await refused('/api/releases/rollback', { sha: sha('9') }, 409, /isn't one of the releases Nova keeps/);
  await refused('/api/releases/rollback', { sha: '/Users/sam/.nova/releases/x' }, 400, /Say which kept release/);
  await refused('/api/releases/rollback', { sha: HEAD, path: R.releasesDir(home) }, 400, /path isn't something/);
  await refused('/api/update/cancel', {}, 409, /No update is waiting/);
  assert.ok(!fake.calls.some(c => c.args.some(a => a.includes('/tarball/'))), 'nothing downloaded');
  assert.ok(!existsSync(R.releasesDir(home)) || !R.readRecord(home).releases.length);
});

test("a paired phone may update, after its confirm on the page, as Owner on that phone; the view rides in both states", async () => {
  const token = await paired('Route Phone');
  const auth = { authorization: `Bearer ${token}` };
  const ps = await (await fetch(P + '/api/state', { headers: auth })).json();
  const ms = await (await fetch(M + '/api/state', { headers: { 'x-nova-token': mainToken } })).json();
  assert.equal(ps.update.running.release, false);
  assert.deepEqual(Object.keys(ps.update).sort(), Object.keys(ms.update).sort());
  // a form post from a page elsewhere: refused before anything
  const form = await fetch(P + '/api/update', { method: 'POST', headers: { ...auth, 'content-type': 'application/x-www-form-urlencoded' }, body: `sha=${HEAD}` });
  assert.equal(form.status, 415);
  const r = await post(P, '/api/update', auth, { sha: HEAD });
  assert.equal(r.status, 202);
  assert.match((await r.json()).text, /^Nova builds 1111111/);
  await self.settled();
  assert.equal(exits, 1);
  assert.equal(R.currentTarget(home), HEAD);
  assert.equal(R.readRecord(home).pending?.by, 'Owner, on Route Phone,');
  const again = await post(M, '/api/update/check', { 'x-nova-token': mainToken }, {});
  assert.equal(again.status, 200);
});
