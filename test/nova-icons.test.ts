// Nova's icons are its sphere: the Mac app's icon and the sphere in its panels, the phone's Home Screen icons, the
// favicon and the mark beside Nova's name, all drawn from web/nova-sphere.js by mac/tools/make-icon.swift and committed.
// Each is a PNG of the size it says, the phone's opaque, as iOS wants them, and the manifest names them at those sizes.
// The page takes its favicon and its mark from the sphere's picture, never the old star, and the server hands the
// picture out. The mark is still unless Nova thinks, and flares once when a thought is done.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NOVA_NO_AGENTS = '1';
process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-icons-'));
const file = (f: string) => readFileSync(new URL(`../${f}`, import.meta.url));
/** A PNG's width, height, bit depth and colour type, from its header: type 2 is RGB, 6 is RGB with alpha. */
const png = (b: Buffer) => {
  assert.equal(b.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'a PNG');
  assert.equal(b.subarray(12, 16).toString('latin1'), 'IHDR');
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20), depth: b[24], type: b[25] };
};
const RGB = 2, RGBA = 6;

test("Nova's icons are PNGs of the sizes they say, and the phone's are opaque, as iOS wants them", () => {
  for (const [f, size, type] of [['web/phone/icon-180.png', 180, RGB], ['web/phone/icon-512.png', 512, RGB], ['web/nova-mark.png', 128, RGBA], ['mac/AppIcon.png', 1024, RGBA], ['mac/Sphere.png', 512, RGBA]] as const)
    assert.deepEqual(png(file(f)), { w: size, h: size, depth: 8, type }, f);
  const { icons } = JSON.parse(file('web/phone/manifest.webmanifest').toString('utf8')) as { icons: { src: string; sizes: string; type: string }[] };
  assert.deepEqual(icons.map(i => i.src), ['/icon-180.png', '/icon-512.png']);
  for (const icon of icons) {
    const { w, h } = png(file(`web/phone${icon.src}`));
    assert.equal(icon.sizes, `${w}x${h}`, icon.src);
    assert.equal(icon.type, 'image/png', icon.src);
  }
});

test('the page takes its favicon and its mark from the picture of the sphere, never the old star', () => {
  const page = file('web/index.html').toString('utf8'), css = file('web/app.css').toString('utf8');
  assert.match(page, /<link rel="icon" type="image\/png" href="\/nova-mark\.png">/);
  assert.match(page, /<link rel="apple-touch-icon" href="\/icon-180\.png">/);
  assert.doesNotMatch(page, /data:image\/svg/, 'no favicon drawn in the page');
  assert.match(css, /nova-mark::after \{[^}]*background: url\(\/nova-mark\.png\)/);
});

test("the dashboard's server hands out the sphere's picture as a PNG, as it does the phone's icons", async () => {
  const { parseConfig } = await import('../src/config.ts');
  const { Store } = await import('../src/db.ts');
  const { Harness } = await import('../src/harness.ts');
  const { startServer } = await import('../src/server.ts');
  const port = await new Promise<number>(resolve => { const s: Server = createServer().listen(0, '127.0.0.1', () => { const n = (s.address() as any).port; s.close(() => resolve(n)); }); });
  const h = new Harness(parseConfig({ port, novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: {} }), new Store(':memory:'));
  const server = startServer(h, { status: () => 'idle', thinking: false } as any, {} as any, port);
  await new Promise(resolve => server.once('listening', resolve));
  after(() => { server.close(); server.closeAllConnections(); });
  for (const [path, f] of [['/nova-mark.png', 'web/nova-mark.png'], ['/icon-180.png', 'web/phone/icon-180.png'], ['/icon-512.png', 'web/phone/icon-512.png']]) {
    const r = await fetch(`http://127.0.0.1:${port}${path}`);
    assert.equal(r.status, 200, path);
    assert.equal(r.headers.get('content-type'), 'image/png', path);
    assert.ok(Buffer.from(await r.arrayBuffer()).equals(file(f)), path);
  }
});

test('the mark flares once when a thought is done, and not when it is meant to stay still', async t => {
  const { NovaMark } = await import(new URL('../web/nova-mark.js', import.meta.url).href);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  /** A mark on the page, with the classes it has. */
  const mark = (still = false) => {
    const m = new NovaMark(), classes = new Set<string>();
    Object.assign(m, { isConnected: true, classList: { add: (c: string) => classes.add(c), remove: (c: string) => classes.delete(c) }, hasAttribute: (a: string) => still && a === 'still' });
    return { m, classes };
  };
  const a = mark();
  a.m.attributeChangedCallback('state', null, 'thinking');
  assert.deepEqual([...a.classes], [], 'thinking: its light breathes (app.css), no flare');
  a.m.attributeChangedCallback('state', 'thinking', null);
  assert.deepEqual([...a.classes], ['flare'], 'the thought done');
  t.mock.timers.tick(899);
  assert.deepEqual([...a.classes], ['flare']);
  t.mock.timers.tick(1);
  assert.deepEqual([...a.classes], [], 'once');
  // a thought that starts again and ends again flares again, for as long as before
  a.m.attributeChangedCallback('state', null, 'thinking');
  a.m.attributeChangedCallback('state', 'thinking', null);
  t.mock.timers.tick(500);
  a.m.attributeChangedCallback('state', null, 'thinking');
  a.m.attributeChangedCallback('state', 'thinking', null);
  t.mock.timers.tick(899);
  assert.deepEqual([...a.classes], ['flare'], 'its own 900 ms');
  t.mock.timers.tick(1);
  assert.deepEqual([...a.classes], []);
  const b = mark(true);
  b.m.attributeChangedCallback('state', 'thinking', null);
  assert.deepEqual([...b.classes], [], 'a still mark stays still');
  const c = mark();
  c.m.attributeChangedCallback('state', 'thinking', null);
  c.m.disconnectedCallback();
  assert.deepEqual([...c.classes], [], 'taken off the page, it lets the flare go');
});
