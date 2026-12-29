// Nova's sphere on Home (web/nova-sphere.js): a place in the sky as a point on it, the turn that shows the sky as from
// the Earth, and its stars (web/stars.js), the brightest of the Yale Bright Star Catalogue: how many, in range,
// brightest first, a few known ones where they are and the colour they are, and the source and licence in the file's
// header. A hand on it: a tap, or a drag that turns the sky with the finger and coasts. The dashboard's server hands
// both files out as JavaScript, which a module script needs. Its light while Owner talks with Nova, and Nubla's orb
// beside it, which follows a call's voices.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NOVA_NO_AGENTS = '1';
process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-sphere-'));
// the page's own modules, as the browser loads them
const { skyPoint, viewMatrix, starColor, starLook, due, FPS, FPS_LIVE, Press, TAP_PX, coast, turnFor, restLift, easeVoice, NublaOrb } = await import(new URL('../web/nova-sphere.js', import.meta.url).href);
const { STARS } = (await import(new URL('../web/stars.js', import.meta.url).href)) as { STARS: [number, number, number, number | null][] };
type V3 = number[];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const near = (a: V3, b: V3, what: string, eps = 1e-4) => assert.ok(a.every((x, i) => Math.abs(x - b[i]) < eps), `${what}: [${a}] is not near [${b}]`);

test('skyPoint: a place in the sky on the unit sphere, x toward RA 0h, y toward RA 6h, z toward the north celestial pole', () => {
  near(skyPoint(0, 0), [1, 0, 0], 'RA 0h on the equator');
  near(skyPoint(90, 0), [0, 1, 0], 'RA 6h');
  near(skyPoint(180, 0), [-1, 0, 0], 'RA 12h');
  near(skyPoint(270, 0), [0, -1, 0], 'RA 18h');
  near(skyPoint(123, 90), [0, 0, 1], 'the north pole, whatever its RA');
  near(skyPoint(321, -90), [0, 0, -1], 'the south pole');
  near(skyPoint(360, 12), skyPoint(0, 12), 'RA 360° is RA 0°', 1e-12);
  near(skyPoint(101.29, -16.72), [-0.1875, 0.9392, -0.2877], 'Sirius, at RA 101.29°, Dec −16.72°');
  // every star lands on the sphere, and two stars are as far apart on it as in the sky: Betelgeuse and Rigel, 18.6°
  for (const [ra, dec] of STARS) assert.ok(Math.abs(dot(skyPoint(ra, dec), skyPoint(ra, dec)) - 1) < 1e-12, `${ra} ${dec}`);
  const apart = (Math.acos(dot(skyPoint(88.79, 7.41), skyPoint(78.63, -8.2))) * 180) / Math.PI;
  assert.ok(Math.abs(apart - 18.6) < 0.05, `${apart}°`);
});

test('the view: the sky at the turn faces Owner, north up and east to the left as from the Earth, and turns west', () => {
  const M: V3[] = viewMatrix(101.29), seen = (p: V3) => M.map(r => dot(r, p));
  // a turn and a mirror: rows of unit length at right angles, with a determinant of −1
  M.forEach((r, i) => M.forEach((s, j) => assert.ok(Math.abs(dot(r, s) - (i === j ? 1 : 0)) < 1e-12, `rows ${i} and ${j}`)));
  const det = M[0][0] * (M[1][1] * M[2][2] - M[1][2] * M[2][1]) - M[0][1] * (M[1][0] * M[2][2] - M[1][2] * M[2][0]) + M[0][2] * (M[1][0] * M[2][1] - M[1][1] * M[2][0]);
  assert.ok(Math.abs(det + 1) < 1e-12, `${det}`);
  const sirius = seen(skyPoint(101.29, -16.72));
  assert.ok(sirius[2] > 0.75, 'Sirius faces him');
  assert.ok(seen(skyPoint(281.29, 16.72))[2] < -0.75, 'the place opposite it is behind the sphere');
  const north = seen([0, 0, 1]);
  assert.ok(north[1] > 0.8 && north[2] > 0.25, 'the north pole is up, leaning toward him');
  assert.ok(seen(skyPoint(111.29, -16.72))[0] < sirius[0] && sirius[0] < seen(skyPoint(91.29, -16.72))[0], 'east of Sirius is to its left, west to its right');
  assert.ok(viewMatrix(102.29).map((r: V3) => dot(r, skyPoint(101.29, -16.72)))[0] > sirius[0], 'turning on carries the stars west');
});

test('the stars: the 1,437 brightest, each [RA, Dec, V, B−V] in range, brightest first', () => {
  assert.equal(STARS.length, 1437);
  for (const s of STARS) {
    const [ra, dec, v, bv] = s;
    assert.equal(s.length, 4, JSON.stringify(s));
    assert.ok(ra >= 0 && ra < 360 && dec >= -90 && dec <= 90, `${s}: its place`);
    assert.ok(v >= -1.46 && v <= 4.9, `${s}: its magnitude`);
    assert.ok(bv === null || (bv >= -0.4 && bv <= 2.7), `${s}: its colour`);
  }
  assert.ok(STARS.every((s, i) => i === 0 || STARS[i - 1][2] <= s[2]), 'brightest first');
  assert.equal(STARS.filter(s => s[3] === null).length, 9, 'B−V only where the catalogue has it');
  // the whole sky: both hemispheres, all the way round
  assert.ok(STARS.some(s => s[1] < -80) && STARS.some(s => s[1] > 85));
  for (let h = 0; h < 24; h++) assert.ok(STARS.some(s => s[0] >= h * 15 && s[0] < h * 15 + 15), `stars at ${h}h`);
});

test('known stars: where they are, as bright as they are, and the colour they are', () => {
  const at = (ra: number, dec: number) => STARS.filter(([r, d]) => Math.abs(r - ra) < 0.05 && Math.abs(d - dec) < 0.05);
  assert.deepEqual(STARS[0], [101.29, -16.72, -1.46, 0], 'Sirius, the brightest, comes first');
  assert.deepEqual(STARS[1], [95.99, -52.7, -0.72, 0.15], 'then Canopus');
  assert.deepEqual(at(279.23, 38.78), [[279.23, 38.78, 0.03, 0]], 'Vega');
  assert.deepEqual(at(213.92, 19.18), [[213.92, 19.18, -0.04, 1.23]], 'Arcturus');
  assert.deepEqual(STARS.filter(s => s[1] > 88), [[37.95, 89.26, 2.02, 0.6]], 'Polaris, the one bright star by the north pole');
  // Orion: red Betelgeuse at one shoulder, blue-white Rigel at the opposite foot
  const [betelgeuse] = at(88.79, 7.41), [rigel] = at(78.63, -8.2);
  assert.deepEqual([betelgeuse, rigel], [[88.79, 7.41, 0.5, 1.85], [78.63, -8.2, 0.12, -0.03]]);
  const red = starColor(betelgeuse[3]), blue = starColor(rigel[3]);
  assert.ok(red[0] > 0.95 && red[2] < 0.5, `Betelgeuse is orange-red: ${red}`);
  assert.ok(blue[2] > 0.95 && blue[0] < 0.85, `Rigel is blue-white: ${blue}`);
  // Sirius is drawn largest and brightest
  const looks = STARS.map(s => starLook(s[2]));
  assert.ok(looks.every(([size, light]) => size <= looks[0][0] && light <= looks[0][1]));
});

test('a star is drawn larger and brighter the brighter it is, and its colour runs from blue to orange with its B−V', () => {
  const looks = [-1.46, 0, 1, 2, 3, 4, 4.9].map(m => starLook(m));
  looks.slice(1).forEach(([size, light], i) => assert.ok(size < looks[i][0] && light < looks[i][1], `magnitude step ${i}`));
  assert.ok(looks.at(-1)[0] >= 2 && looks.at(-1)[1] >= 0.5, 'the faintest still show');
  const bvs = [-0.26, 0, 0.3, 0.65, 1, 1.5, 2.68];
  const warmth = bvs.map(bv => { const [r, , b] = starColor(bv); return r / b; });
  warmth.slice(1).forEach((w, i) => assert.ok(w > warmth[i], `B−V ${bvs[i + 1]} is warmer than ${bvs[i]}`));
  assert.deepEqual(starColor(null), [1, 1, 1], 'white where the catalogue has no B−V');
  for (const bv of [...bvs, -3, 9]) for (const c of starColor(bv)) assert.ok(c >= 0 && c <= 1, `${bv}: ${starColor(bv)}`);
});

test('the sphere is drawn at most 30 times a second while it only turns, whatever the display, and at most 60 under a hand, coasting or on a call', () => {
  const drawn = (hz: number, fps?: number) => { let last = 0, n = 0; for (let i = 1; i <= hz; i++) { const now = (i * 1000) / hz; if (due(now, last, fps)) { n++; last = now; } } return n; };
  assert.equal(FPS, 30);
  assert.deepEqual([drawn(30), drawn(60), drawn(120)], [30, 30, 30], 'a 120 Hz screen draws a quarter of its frames, a 60 Hz one half');
  assert.equal(FPS_LIVE, 60);
  assert.deepEqual([drawn(60, FPS_LIVE), drawn(120, FPS_LIVE)], [60, 60], 'a finger, or a voice, gets a 60 Hz screen at its own pace');
});

test('a press on the sphere: a tap if it moved less than 6 px; past that the sky turns with the finger, and coasts at the speed it had as he let go', () => {
  const r = 200;
  assert.equal(TAP_PX, 6);
  // a little wobble is still a tap, and turns nothing
  let p = new Press(100, 100, 0, r);
  assert.equal(p.move(103, 104, 16), 0);
  assert.deepEqual(p.up(30), { tap: true, speed: 0 });
  // a drag to the right turns the sky to the right, the whole way from where the press began: what was under the finger stays under it
  p = new Press(100, 100, 0, r);
  const turned = p.move(110, 100, 16) + p.move(130, 100, 32) + p.move(150, 100, 48);
  assert.ok(Math.abs(turned - turnFor(50, r)) < 1e-9 && turned > 0, `turned ${turned}°`);
  const flick = p.up(56);
  assert.equal(flick.tap, false);
  assert.ok(flick.speed > 100 && flick.speed <= 540, `it coasts on at ${flick.speed}°/s`);
  // a finger that stopped before letting go leaves it still; to the left, it turns the other way
  p = new Press(100, 100, 0, r);
  p.move(160, 100, 16);
  assert.deepEqual(p.up(300), { tap: false, speed: 0 });
  p = new Press(100, 100, 0, r);
  assert.ok(p.move(80, 100, 16) < 0);
  // however hard the flick, a turn and a half a second at most
  p = new Press(0, 0, 0, r);
  p.move(400, 0, 1);
  assert.equal(p.up(2).speed, 540);
});

test('the turn under a finger, and the coast after it: a quarter of the way round for a quarter circle, halving every 0.4 s', () => {
  assert.ok(Math.abs(turnFor((Math.PI / 2) * 200, 200) - 90) < 1e-9);
  assert.equal(coast(200, 0.4), 100);
  assert.ok(Math.abs(coast(200, 1.2) - 25) < 1e-9);
  assert.equal(coast(-80, 0.4), -40);
});

test('web/stars.js says where its stars come from and under what licence', () => {
  const head = readFileSync(new URL('../web/stars.js', import.meta.url), 'utf8').split('export const STARS')[0];
  for (const words of ['the 1,437 stars of visual magnitude 4.9 or brighter', 'Yale Bright Star Catalogue', '5th revised edition (Hoffleit & Warren 1991; CDS catalogue V/50)', "NASA's HEASARC", 'Public domain.', 'tools/bright-stars.mjs'])
    assert.ok(head.replace(/\n\/\/ /g, ' ').includes(words), words);
});

test("the dashboard's server hands out the sphere and its stars as JavaScript, as it does Nova's mark", async () => {
  const { parseConfig } = await import('../src/config.ts');
  const { Store } = await import('../src/db.ts');
  const { Harness } = await import('../src/harness.ts');
  const { startServer } = await import('../src/server.ts');
  const port = await new Promise<number>(resolve => { const s: Server = createServer().listen(0, '127.0.0.1', () => { const n = (s.address() as any).port; s.close(() => resolve(n)); }); });
  const h = new Harness(parseConfig({ port, novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: {} }), new Store(':memory:'));
  const server = startServer(h, { status: () => 'idle', thinking: false } as any, {} as any, port);
  await new Promise(resolve => server.once('listening', resolve));
  after(() => { server.close(); server.closeAllConnections(); });
  for (const file of ['nova-sphere.js', 'stars.js', 'nova-mark.js']) {
    const r = await fetch(`http://127.0.0.1:${port}/${file}`);
    assert.equal(r.status, 200, file);
    assert.match(r.headers.get('content-type') ?? '', /^application\/javascript/, file);
    assert.equal(await r.text(), readFileSync(new URL(`../web/${file}`, import.meta.url), 'utf8'), file);
  }
});

test("Nova's rim before the voices: lit and steady while Owner talks with Nova, breathing while Nova works, and a call's own states as before", () => {
  const at = (call: string | undefined, busy: boolean, lit: boolean, breath: number) => +restLift(call, busy, lit, breath).toFixed(3);
  assert.deepEqual([at(undefined, false, false, 1), at(undefined, false, true, 0), at(undefined, false, true, 1)], [0, 0.2, 0.2], 'at rest; lit, steady');
  assert.deepEqual([at(undefined, true, false, 0), at(undefined, true, false, 1), at(undefined, true, true, 1)], [0, 0.15, 0.35], 'working, breathing; lit and working');
  for (const lit of [false, true]) assert.deepEqual(['calling', 'waiting', 'live', 'muted'].map(c => at(c, false, lit, 1)), [0.6, 0.5, 0.2, 0.05], `a call's states, lit ${lit}`);
});

test("a call's voices as a light follows them: the call's own most, his at 0.6, quick to rise and slower to fall", () => {
  const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);
  assert.equal(easeVoice(0, null), 0);
  near(easeVoice(0, { nova: 0.8, you: 0 }), 0.4);
  near(easeVoice(0, { nova: 0, you: 1 }), 0.3);
  near(easeVoice(0, { nova: 0.2, you: 1 }), 0.3);
  near(easeVoice(0.8, { nova: 0, you: 0 }), 0.68);
});

test("Nubla's orb follows a call's voices: each frame puts them in its --voice style; off a call, or with no level, it rests at 0 and asks for no frames", () => {
  const frames: (() => void)[] = [];
  const g = globalThis as any, before = [g.requestAnimationFrame, g.cancelAnimationFrame];
  g.requestAnimationFrame = (f: () => void) => frames.push(f);
  g.cancelAnimationFrame = () => {};
  try {
    const style = new Map<string, string>();
    const orb: any = Object.assign(new NublaOrb(), { dataset: {}, style: { setProperty: (k: string, v: string) => style.set(k, v) }, isConnected: true });
    orb.connectedCallback();
    assert.deepEqual([style.get('--voice'), frames.length], ['0.000', 0], 'no call: at rest');
    orb.dataset.call = 'live'; orb.attributeChangedCallback();
    assert.deepEqual([style.get('--voice'), frames.length], ['0.000', 0], 'a call with no level yet: nothing to follow');
    orb.level = () => ({ nova: 0.8, you: 0 });
    assert.deepEqual([style.get('--voice'), frames.length], ['0.400', 1], 'the level set: it follows at once, and asks for the next frame');
    frames.shift()!();
    assert.deepEqual([style.get('--voice'), frames.length], ['0.600', 1], 'each frame eases it on');
    orb.level = orb.level;
    assert.deepEqual([style.get('--voice'), frames.length], ['0.600', 1], 'the same level again changes nothing');
    orb.dataset.call = 'waiting'; orb.attributeChangedCallback();
    assert.equal(frames.length, 1, 'a frame already asked for: no second one');
    delete orb.dataset.call; orb.attributeChangedCallback();
    assert.equal(style.get('--voice'), '0.000', 'the call over: back to 0');
    frames.shift()!();
    assert.deepEqual([style.get('--voice'), frames.length], ['0.000', 0], 'and no more frames');
  } finally { [g.requestAnimationFrame, g.cancelAnimationFrame] = before; }
});

test("Nubla's orb on Home: beside Nova's sphere, a button with its name, the sphere module's own element, and styled for each state, held still under reduced motion", () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(html, /<div class="nova-hero" id="novaHero"><div class="nova-pair"><nova-sphere id="novaSphere"[^>]*><\/nova-sphere><button class="nubla-body" id="nublaOrb" type="button" aria-label="Call Nubla"><nubla-orb aria-hidden="true"><\/nubla-orb><span class="nubla-name" aria-hidden="true">Nubla<\/span><\/button><\/div><div class="nova-name">Nova<\/div>/);
  assert.match(readFileSync(new URL('../web/nova-sphere.js', import.meta.url), 'utf8'), /customElements\.define\('nubla-orb', NublaOrb\)/);
  const css = readFileSync(new URL('../web/app.css', import.meta.url), 'utf8');
  for (const rule of ['nubla-orb[data-lit], nubla-orb[data-call] { opacity: 1;', 'nubla-orb[data-lit]::before {', 'nubla-orb[data-busy]::before, nubla-orb[data-call="calling"]::before', 'nubla-orb[data-call="live"]::before { opacity: calc(.5 + 1.2 * var(--voice))', 'transform: scale(calc(1 + .35 * var(--voice)))']) assert.ok(css.includes(rule), rule);
  const still = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce) {\n  .nlive'));
  assert.ok(still.slice(0, still.indexOf('\n}')).includes('nubla-orb::before { animation: none !important; }'), 'reduced motion holds its glow still');
});
