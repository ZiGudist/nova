// The public README and what stands around it, for strangers: its parts and links, its images, the tool that makes them
// from invented data, and the words it owes them. Each checker here also fails on a bad sample, so a green run means
// something. No test reads the public repository's address on GitHub, which doesn't know it yet.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { crc32, deflateSync, inflateSync } from 'node:zlib';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TOOL = join(ROOT, 'tools/readme-media');
const tmp = mkdtempSync(join(tmpdir(), 'nova-readme-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
const read = (f: string) => readFileSync(join(ROOT, f), 'utf8');
/** A module of the tool, as the tool loads it: the path isn't a literal, since tools/ holds plain JavaScript. */
const toolModule = (f: string): Promise<any> => import(pathToFileURL(join(TOOL, f)).href);

// ---------- the tool refuses a real home ----------

let n = 0;
/** A fake person: a home folder with a Nova home in it, which holds files as a real one does. */
function person() {
  const home = join(tmp, `person-${++n}`), nova = join(home, '.nova');
  mkdirSync(join(nova, 'worktrees'), { recursive: true });
  writeFileSync(join(nova, 'nova.config.json'), '{}');
  return { home, nova, config: join(nova, 'nova.config.json') };
}
const make = (env: Record<string, string | undefined>, ...args: string[]) => spawnSync(process.execPath, [join(TOOL, 'make.mjs'), ...args], { env: { PATH: process.env.PATH, ...env } as NodeJS.ProcessEnv, encoding: 'utf8', cwd: tmp });
const fresh = () => { const d = join(tmp, `fresh-${++n}`); mkdirSync(d); return { home: join(d, 'home'), config: join(d, 'nova.config.json') }; };
/** Everything under a folder: a refusal writes nothing. */
function tree(dir: string): string[] { return readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort(); }

function refuses(what: string, env: Record<string, string | undefined>, says: RegExp, watch: string) {
  const before = tree(watch);
  const r = make(env);
  assert.notEqual(r.status, 0, `${what}: it ran. ${r.stdout}${r.stderr}`);
  assert.match(r.stdout + r.stderr, says, what);
  assert.deepEqual(tree(watch), before, `${what}: it wrote something`);
}

test('the tool refuses to run when NOVA_HOME or NOVA_CONFIG is unset', () => {
  const p = person(), ok = fresh();
  refuses('neither', { HOME: p.home }, /NOVA_HOME is not set/, p.home);
  refuses('no config', { HOME: p.home, NOVA_HOME: ok.home }, /NOVA_CONFIG is not set/, p.home);
  refuses('no home', { HOME: p.home, NOVA_CONFIG: ok.config }, /NOVA_HOME is not set/, p.home);
  refuses('an empty home', { HOME: p.home, NOVA_HOME: '', NOVA_CONFIG: ok.config }, /NOVA_HOME is not set/, p.home);
  refuses('an empty config', { HOME: p.home, NOVA_HOME: ok.home, NOVA_CONFIG: ' ' }, /NOVA_CONFIG is not set/, p.home);
  assert.ok(!existsSync(ok.home) && !existsSync(ok.config));
});

test('the tool refuses the real NOVA_HOME, however it is written', () => {
  const p = person(), ok = fresh(), link = join(p.home, 'link'), linkedParent = join(p.home, 'parent');
  symlinkSync(p.nova, link);
  symlinkSync(p.home, linkedParent);
  const spellings: [string, string][] = [
    ['the path', p.nova], ['a trailing slash', `${p.nova}/`], ['a dot in it', `${p.home}/./.nova`], ['a tilde', '~/.nova'], ['other capitals', join(p.home, '.NOVA')],
    ['a link to it', link], ['a link above it', join(linkedParent, '.nova')], ['a folder inside it', join(p.nova, 'throwaway')], ['one to come, behind a link', join(link, 'not', 'yet')],
    ['from the folder above', `${p.home}/x/../.nova`],
  ];
  for (const [what, home] of spellings) refuses(what, { HOME: p.home, NOVA_HOME: home, NOVA_CONFIG: ok.config }, /NOVA_HOME .*real/, p.home);
  // a relative path, from the folder it runs in
  const r = spawnSync(process.execPath, [join(TOOL, 'make.mjs')], { env: { PATH: process.env.PATH, HOME: p.home, NOVA_HOME: '.nova', NOVA_CONFIG: ok.config }, encoding: 'utf8', cwd: p.home });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /NOVA_HOME .*real/);
  assert.ok(!existsSync(ok.config), 'it wrote no config');
});

test('the tool refuses the real NOVA_CONFIG, however it is written, and the checkout\'s own', () => {
  const p = person(), ok = fresh(), link = join(p.home, 'config-link'), folder = join(p.home, 'link');
  symlinkSync(p.config, link);
  symlinkSync(p.nova, folder);
  const spellings: [string, string][] = [
    ['the path', p.config], ['a tilde', '~/.nova/nova.config.json'], ['other capitals', join(p.nova, 'NOVA.CONFIG.JSON')], ['a link to it', link], ['through a linked folder', join(folder, 'nova.config.json')],
    ['one to come, in the real home', join(p.nova, 'other.json')], ['one to come, behind a link', join(folder, 'not', 'yet.json')],
  ];
  for (const [what, config] of spellings) refuses(what, { HOME: p.home, NOVA_HOME: ok.home, NOVA_CONFIG: config }, /NOVA_CONFIG .*real/, p.home);
  const r = make({ HOME: p.home, NOVA_HOME: ok.home, NOVA_CONFIG: join(ROOT, 'nova.config.json') });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /NOVA_CONFIG .*real/, "the checkout's config is the live one before Nova's first switch");
});

test("the tool knows the real home from the password database too, so a fake HOME doesn't get past it", () => {
  const p = person(), ok = fresh(), real = userInfo().homedir;
  refuses('NOVA_HOME', { HOME: p.home, NOVA_HOME: join(real, '.nova'), NOVA_CONFIG: ok.config }, /NOVA_HOME .*real/, p.home);
  refuses('NOVA_CONFIG', { HOME: p.home, NOVA_HOME: ok.home, NOVA_CONFIG: join(real, '.nova', 'nova.config.json') }, /NOVA_CONFIG .*real/, p.home);
  assert.ok(!existsSync(ok.home) && !existsSync(ok.config));
});

test('the tool refuses a home with anything in it and a config that exists, since a copy of real data would pass any other test', () => {
  const p = person(), ok = fresh(), copy = join(tmp, 'a-copy'), there = join(tmp, 'there.json'), dangling = join(tmp, 'dangling');
  mkdirSync(copy);
  writeFileSync(join(copy, 'nova.db'), 'a copy of real data');
  writeFileSync(there, '{}');
  symlinkSync(join(p.nova, 'gone'), dangling);
  refuses('a home that holds a file', { HOME: p.home, NOVA_HOME: copy, NOVA_CONFIG: ok.config }, /NOVA_HOME .*holds/, tmp);
  refuses('a config that exists', { HOME: p.home, NOVA_HOME: ok.home, NOVA_CONFIG: there }, /NOVA_CONFIG .*already/, tmp);
  refuses('a home that is a file', { HOME: p.home, NOVA_HOME: there, NOVA_CONFIG: ok.config }, /NOVA_HOME /, tmp);
  refuses('a link that leads nowhere', { HOME: p.home, NOVA_HOME: dangling, NOVA_CONFIG: ok.config }, /NOVA_HOME .*nowhere/, tmp);
  refuses('a config link that leads nowhere', { HOME: p.home, NOVA_HOME: ok.home, NOVA_CONFIG: dangling }, /NOVA_CONFIG .*nowhere/, tmp);
});

test('a good pair passes, so the refusals above prove something: --check says so and makes nothing', () => {
  const p = person(), ok = fresh(), empty = join(tmp, 'empty-home');
  mkdirSync(empty);
  for (const [home, config] of [[ok.home, ok.config], [empty, ok.config], [join(p.nova, 'worktrees', 'job', '.nova-tmp', 'home'), join(p.nova, 'worktrees', 'job', '.nova-tmp', 'nova.config.json')]]) {
    const r = make({ HOME: p.home, NOVA_HOME: home, NOVA_CONFIG: config }, '--check');
    assert.equal(r.status, 0, `${home}: ${r.stdout}${r.stderr}`);
    assert.ok(!existsSync(config), 'it made no config');
  }
  assert.ok(!existsSync(ok.home), 'it made no home');
  const other = fresh(), unknown = make({ HOME: p.home, NOVA_HOME: other.home, NOVA_CONFIG: other.config }, 'pictures');
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /I don't know pictures/);
  assert.ok(!existsSync(other.home) && !existsSync(other.config), 'a name it does not know makes nothing');
  assert.deepEqual(readdirSync(empty), []);
});

test('before the guard passes make.mjs loads only the guard and Node: everything else comes in with a dynamic import after it', () => {
  const statics = (text: string) => [...text.matchAll(/^import\s[^'"]*['"]([^'"]+)['"]/gm)].map(m => m[1]);
  const bad = (text: string) => statics(text).filter(s => !s.startsWith('node:') && s !== './guard.mjs');
  const source = readFileSync(join(TOOL, 'make.mjs'), 'utf8'), guard = readFileSync(join(TOOL, 'guard.mjs'), 'utf8');
  assert.deepEqual(bad(source), []);
  assert.deepEqual(statics(guard).filter(s => !s.startsWith('node:')), [], 'the guard itself loads only Node');
  assert.ok(source.indexOf('refusal(') < source.indexOf('await import('), 'it asks the guard first');
  assert.deepEqual(bad("import { x } from '../../src/config.ts';\n"), ['../../src/config.ts'], 'the checker sees a static import');
});

// ---------- the invented config: the real `claude` program never runs ----------

test('the invented config names the stand-in for claude, which answers only `auth status`, with an invented address', async () => {
  const { inventedConfig, writeStub } = await toolModule('invented.mjs');
  const folder = join(tmp, 'stub');
  mkdirSync(folder);
  const stub = writeStub(folder);
  assert.ok(stub.startsWith(folder), 'it lives in the throwaway folder');
  assert.equal(inventedConfig({ port: 1234, stub, projects: {} }).claudePath, stub);
  const status = spawnSync(stub, ['auth', 'status'], { encoding: 'utf8' });
  assert.equal(status.status, 0);
  assert.match(JSON.parse(status.stdout).email, /@example\.com$/);
  for (const args of [[], ['--print', 'hi'], ['auth', 'login'], ['auth'], ['status'], ['auth', 'status', '--json', '--text']]) {
    const r = spawnSync(stub, args, { encoding: 'utf8' });
    assert.equal(r.status, 1, args.join(' '));
    assert.equal(r.stdout, '', args.join(' '));
  }
  assert.ok(lstatSync(stub).isFile());
});

test("the tool's browser and screens keep real data out: a mock keychain, a throwaway profile, only this machine and the fonts, the stand-in for claude, and no gh login", () => {
  const browser = readFileSync(join(TOOL, 'browser.mjs'), 'utf8'), screens = readFileSync(join(TOOL, 'screens.mjs'), 'utf8');
  assert.match(browser, /'--use-mock-keychain'/);
  assert.match(browser, /--user-data-dir=\$\{profile\}/);
  assert.match(browser, /--host-resolver-rules=MAP \* ~NOTFOUND, EXCLUDE 127\.0\.0\.1, EXCLUDE fonts\.googleapis\.com, EXCLUDE fonts\.gstatic\.com/, 'so no real avatar reaches a picture');
  assert.match(screens, /h\.cfg\.claudePath !== stub\) throw/);
  assert.match(screens, /githubAuth\(\)\)\.login\) throw/);
  assert.doesNotMatch(screens, /\bh\.start\(/, 'the harness never starts');
});

// ---------- a PNG, read by nothing of the tool's ----------

const ALLOWED_CHUNKS = new Set(['IHDR', 'PLTE', 'tRNS', 'acTL', 'fcTL', 'IDAT', 'fdAT', 'IEND']);
const inflated = (data: Buffer) => { const r = inflateSync(data, { info: true }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } }; return { out: r.buffer, used: r.engine.bytesWritten }; };
/**
 * Checks a PNG from its bytes: only the tool's 8 chunks, each with its checksum, nothing after its end, and every frame
 * inflating to exactly what its width and height give, with nothing after the stream. Says how many frames it holds.
 */
function checkPng(buf: Buffer, name = 'the image') {
  assert.ok(buf.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')), `${name} is no PNG`);
  let width = 0, height = 0, channels = 0, declared: number | null = null, sequence = 0, ended = false;
  const frames: { w: number; h: number; parts: Buffer[] }[] = [];
  let idat: { w: number; h: number; parts: Buffer[] } | null = null;
  for (let at = 8; at < buf.length;) {
    assert.ok(!ended, `${name} has bytes after its end`);
    assert.ok(at + 12 <= buf.length, `${name} is cut short`);
    const len = buf.readUInt32BE(at), type = buf.toString('latin1', at + 4, at + 8);
    assert.ok(at + 12 + len <= buf.length, `${name} is cut short`);
    assert.ok(ALLOWED_CHUNKS.has(type), `${name} holds a ${type} chunk`);
    const data = buf.subarray(at + 8, at + 8 + len);
    assert.equal(buf.readUInt32BE(at + 8 + len), crc32(buf.subarray(at + 4, at + 8 + len)), `${name}: the checksum of its ${type}`);
    at += 12 + len;
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      assert.equal(data[8], 8, `${name}: 8 bits a channel`);
      channels = ({ 2: 3, 3: 1, 6: 4 } as Record<number, number>)[data[9]];
      assert.ok(channels, `${name}: colour type ${data[9]}`);
      assert.equal(data[12], 0, `${name} is interlaced`);
    } else if (type === 'acTL') declared = data.readUInt32BE(0);
    else if (type === 'fcTL') {
      assert.equal(data.readUInt32BE(0), sequence++, `${name}: a frame out of order`);
      const f = { w: data.readUInt32BE(4), h: data.readUInt32BE(8), parts: [] as Buffer[] };
      assert.ok(data.readUInt32BE(12) + f.w <= width && data.readUInt32BE(16) + f.h <= height, `${name}: a frame outside the image`);
      frames.push(f);
      if (!idat) idat = f;
    } else if (type === 'IDAT') {
      if (!idat) { idat = { w: width, h: height, parts: [] }; frames.push(idat); }
      idat.parts.push(data);
    } else if (type === 'fdAT') {
      assert.equal(data.readUInt32BE(0), sequence++, `${name}: a frame's data out of order`);
      frames.at(-1)!.parts.push(data.subarray(4));
    } else if (type === 'IEND') ended = true;
  }
  assert.ok(ended, `${name} has no end`);
  assert.equal(frames.length, declared ?? 1, `${name}: its frames against what acTL says`);
  frames.forEach((f, i) => {
    const data = Buffer.concat(f.parts), { out, used } = inflated(data);
    assert.equal(out.length, (f.w * channels + 1) * f.h, `${name}: frame ${i} of ${f.w} x ${f.h} inflates to ${out.length} bytes`);
    assert.equal(used, data.length, `${name}: frame ${i} has bytes after its stream`);
  });
  return { width, height, frames: frames.length };
}

// samples for the checker, each a PNG of 2 x 1, with a chunk or a stream in it that is wrong
const chunk = (name: string, data: Buffer = Buffer.alloc(0)) => { const c = Buffer.concat([Buffer.from(name, 'latin1'), data]), len = Buffer.alloc(4), crc = Buffer.alloc(4); len.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(c)); return Buffer.concat([len, c, crc]); };
const u32s = (...v: number[]) => { const b = Buffer.alloc(v.length * 4); v.forEach((x, i) => b.writeUInt32BE(x, i * 4)); return b; };
const IHDR = chunk('IHDR', Buffer.concat([u32s(2, 1), Buffer.from([8, 6, 0, 0, 0])]));
const SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex'), ROW = Buffer.alloc(9);
const samplePng = (...parts: Buffer[]) => Buffer.concat([SIGNATURE, IHDR, ...parts]);
const fcTL = (seq: number, w = 2, h = 1) => { const b = Buffer.alloc(26); b.writeUInt32BE(seq, 0); b.writeUInt32BE(w, 4); b.writeUInt32BE(h, 8); b.writeUInt16BE(10, 20); b.writeUInt16BE(100, 22); return chunk('fcTL', b); };

test('the PNG checker passes a good sample and fails each bad one', () => {
  const good = samplePng(chunk('IDAT', deflateSync(ROW)), chunk('IEND'));
  assert.deepEqual(checkPng(good), { width: 2, height: 1, frames: 1 });
  const animated = samplePng(chunk('acTL', u32s(2, 0)), fcTL(0), chunk('IDAT', deflateSync(ROW)), fcTL(1), chunk('fdAT', Buffer.concat([u32s(2), deflateSync(ROW)])), chunk('IEND'));
  assert.deepEqual(checkPng(animated), { width: 2, height: 1, frames: 2 });
  const fails = (what: string, buf: Buffer, says: RegExp) => assert.throws(() => checkPng(buf), says, what);
  fails('a text chunk', samplePng(chunk('tEXt', Buffer.from('a\0b')), chunk('IDAT', deflateSync(ROW)), chunk('IEND')), /tEXt/);
  fails('an unknown chunk', samplePng(chunk('novA', Buffer.from('x')), chunk('IDAT', deflateSync(ROW)), chunk('IEND')), /novA/);
  fails('bytes after the end', Buffer.concat([good, Buffer.from('more')]), /after its end/);
  fails('no end', samplePng(chunk('IDAT', deflateSync(ROW))), /no end/);
  const flipped = Buffer.from(good); flipped[flipped.length - 1] ^= 1;
  fails('a bad checksum', flipped, /checksum/);
  fails('too few bytes in a frame', samplePng(chunk('IDAT', deflateSync(ROW.subarray(1))), chunk('IEND')), /inflates to 8/);
  fails('too many bytes in a frame', samplePng(chunk('IDAT', deflateSync(Buffer.alloc(10))), chunk('IEND')), /inflates to 10/);
  fails('bytes hidden after the stream', samplePng(chunk('IDAT', Buffer.concat([deflateSync(ROW), Buffer.from('hidden')])), chunk('IEND')), /after its stream/);
  fails('more frames than acTL says', samplePng(chunk('acTL', u32s(1, 0)), fcTL(0), chunk('IDAT', deflateSync(ROW)), fcTL(1), chunk('fdAT', Buffer.concat([u32s(2), deflateSync(ROW)])), chunk('IEND')), /what acTL says/);
  fails('frames out of order', samplePng(chunk('acTL', u32s(2, 0)), fcTL(0), chunk('IDAT', deflateSync(ROW)), fcTL(5), chunk('fdAT', Buffer.concat([u32s(6), deflateSync(ROW)])), chunk('IEND')), /out of order/);
  fails('a frame outside the image', samplePng(chunk('acTL', u32s(1, 0)), fcTL(0, 3, 1), chunk('IDAT', deflateSync(Buffer.alloc(13))), chunk('IEND')), /outside the image/);
});

test("the tool's PNG holds what went in: each frame back exactly, only its 8 chunks, and frames.mjs writes one plain PNG for each frame acTL counts", async () => {
  const { writePng, readPng } = await toolModule('png.mjs');
  const rgba = (paint: (x: number, y: number) => number[]) => { const b = Buffer.alloc(20 * 10 * 4); for (let y = 0; y < 10; y++) for (let x = 0; x < 20; x++) b.set(paint(x, y), (y * 20 + x) * 4); return b; };
  const one = rgba(() => [10, 20, 30, 255]), two = rgba((x, y) => (x > 3 && x < 8 && y === 4 ? [200, 10, 10, 255] : [10, 20, 30, 255])), three = rgba((x, y) => (x === 19 ? [0, 200, 0, 255] : x > 3 && x < 8 && y === 4 ? [200, 10, 10, 255] : [10, 20, 30, 255]));
  const png: Buffer = writePng({ width: 20, height: 10, frames: [{ rgba: one, delay: 500 }, { rgba: one, delay: 500 }, { rgba: two, delay: 200 }, { rgba: three, delay: 300 }] });
  assert.deepEqual(checkPng(png), { width: 20, height: 10, frames: 3 }, 'two frames alike are one, held for both');
  const back = readPng(png);
  assert.deepEqual(back.frames.map((f: { delay: number }) => f.delay), [1000, 200, 300]);
  back.frames.forEach((f: { rgba: Buffer }, i: number) => assert.ok(f.rgba.equals([one, two, three][i]), `frame ${i}`));

  const file = join(tmp, 'three.png'), folder = join(tmp, 'three');
  writeFileSync(file, png);
  const r = spawnSync(process.execPath, [join(TOOL, 'frames.mjs'), file, folder], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(readdirSync(folder).sort(), ['f000.png', 'f001.png', 'f002.png']);
  readdirSync(folder).sort().forEach((f, i) => {
    const plain = readFileSync(join(folder, f));
    assert.deepEqual(checkPng(plain, f), { width: 20, height: 10, frames: 1 });
    assert.ok(readPng(plain).frames[0].rgba.equals([one, two, three][i]), f);
  });
  assert.notEqual(spawnSync(process.execPath, [join(TOOL, 'frames.mjs')], { encoding: 'utf8' }).status, 0, 'with no file it says how');
});

test("the tool's PNG keeps a see-through picture see-through, and cuts many colours down to 256", async () => {
  const { writePng, readPng } = await toolModule('png.mjs');
  const glow = Buffer.alloc(64 * 64 * 4);
  for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) glow.set([x * 4, y * 4, (x ^ y) * 4, x < 8 ? 0 : x < 16 ? 128 : 255], (y * 64 + x) * 4);
  const png: Buffer = writePng({ width: 64, height: 64, frames: [{ rgba: glow, delay: 100 }, { rgba: Buffer.from(glow).fill(255, 0, 4), delay: 100 }] });
  assert.deepEqual(checkPng(png), { width: 64, height: 64, frames: 2 });
  const [first] = readPng(png).frames;
  for (const [x, y, a] of [[2, 2, 0], [10, 10, 128], [40, 40, 255]]) assert.ok(Math.abs(first.rgba[(y * 64 + x) * 4 + 3] - a) < 24, `the alpha at ${x}, ${y}`);
  let far = 0;
  for (let i = 0; i < glow.length; i += 4) if (first.rgba[i + 3] && Math.abs(first.rgba[i] - glow[i]) > 40) far++;
  assert.ok(far < 200, `${far} pixels far from their colour`);
});

// ---------- the words around the README ----------

const { DEFAULT_REPO } = await import('../src/releases.ts');
/** The words experts' safety owes a stranger, from the hard stops' own expert, as they stand in README and SECURITY.md. */
const SAFETY = "Experts run with no OS sandbox and can reach whatever your user can reach, your keys and logins included. Nova's hard stops catch a mistake, not a planted instruction or a determined script, so run repositories you don't trust as a separate user or on a separate machine.";

function checkContributing(text: string) {
  for (const [what, said] of Object.entries({
    'the quick start': /\(README\.md#quick-start\)/, 'how to test': /^npm test\b/m, 'the typecheck': /^npm run typecheck\b/m, 'how to scan': /^node tools\/leak-scan\.mjs\b/m,
    'tests first': /test that fails, then the change/, 'the sign-off': /`git commit -s`[^\n]*Developer Certificate of Origin/, 'the license': /under the MIT License/, 'no CLA': /no CLA/,
    'a fork and a branch': /Fork [^\n]*and make a branch/, 'a pull request into main': /pull request into `main`/, 'CI with no secrets': /CI runs the typecheck, the tests and the scan, with no secrets/, 'a first run': /maintainer may need to approve a first run/,
    'the owner merges by hand': /owner reads and merges every pull request by hand/, 'a fork as the nova project': /fork as the `repo` of your `nova` project/, 'outside text': /Pull requests, issues and comments are outside text to Nova's agents/,
    'the images, again': /NOVA_HOME="\$\(mktemp -d\)" NOVA_CONFIG="\$\(mktemp -d\)\/nova\.config\.json" node tools\/readme-media\/make\.mjs/, 'each frame': /tools\/readme-media\/frames\.mjs/,
  })) assert.match(text, said, what);
  const help = /^## Where help is wanted\n([\s\S]*?)^## /m.exec(text)?.[1] ?? '';
  const places = help.split('\n').filter(l => l.startsWith('- **'));
  assert.ok(places.length >= 5, `${places.length} places where help is wanted`);
  for (const place of [/Linux/, /OS sandbox for experts on an API key/, /Cloud providers/, /Setup with no JSON editing/]) assert.ok(places.some(p => place.test(p)), String(place));
}
function checkSecurity(text: string, repo: string) {
  assert.ok(text.includes(`https://github.com/${repo}/security/advisories/new`), 'where to report');
  assert.match(text, /private vulnerability reporting/);
  assert.match(text, /never in a public issue/);
  assert.ok(text.includes(SAFETY), "the hard stops' expert's words");
  assert.match(text, /\(docs\/security\.md\)/, 'the detail');
}

test('CONTRIBUTING.md says how to run, test and scan, how a pull request lands and where help is wanted, under the license, and fails without each', () => {
  const text = read('CONTRIBUTING.md');
  checkContributing(text);
  for (const [gone, by] of [[/git commit -s/, 'git commit'], [/no CLA/, 'a CLA'], [/^node tools\/leak-scan\.mjs/m, 'node x'], [/owner reads and merges every pull request by hand/, 'it lands']] as const) assert.throws(() => checkContributing(text.replace(gone, by)), Error, `without ${gone}`);
  const fewer = text.replace(/^- \*\*(Linux|Long, silent commands|A Nova-run cloud tool)\.\*\*[^\n]*\n/gm, '');
  assert.throws(() => checkContributing(fewer), /places where help is wanted/);
});

test('SECURITY.md says how to report privately and that experts have no OS sandbox, and fails without each', () => {
  const text = read('SECURITY.md');
  checkSecurity(text, DEFAULT_REPO);
  assert.throws(() => checkSecurity(text.replace('/security/advisories/new', '/issues'), DEFAULT_REPO), /where to report/);
  assert.throws(() => checkSecurity(text.replace('no OS sandbox and can', 'an OS sandbox and can'), DEFAULT_REPO), /expert's words/);
  assert.throws(() => checkSecurity(text.replace('never in a public issue', 'in an issue'), DEFAULT_REPO));
});

test("GitHub's issue and pull request templates are there, and config.yml sends a security problem to the private report", () => {
  for (const f of ['bug_report.md', 'feature_request.md']) assert.match(read(`.github/ISSUE_TEMPLATE/${f}`), /^---\nname: .+\nabout: .+\nlabels: .+\n---\n/, f);
  assert.ok(read('.github/ISSUE_TEMPLATE/config.yml').includes(`url: https://github.com/${DEFAULT_REPO}/security/advisories/new`));
  const pr = read('.github/PULL_REQUEST_TEMPLATE.md');
  for (const said of ['A test fails without this change', '`npm test`', '`npm run typecheck`', '`node tools/leak-scan.mjs`', '`git commit -s`']) assert.ok(pr.includes(said), said);
});

// ---------- README: its parts, links, images and words ----------

const PARTS = ['# Nova', '## See it work', '## How a task runs', '## Quick start', '## Login and cost', '## Safety', '## Contributing', '## License'];
const unfenced = (text: string) => text.replace(/^```[\s\S]*?^```$/gm, '');
function checkParts(text: string) {
  const lines = text.split('\n');
  assert.ok(lines.length <= 301 && (lines.length <= 300 || lines.at(-1) === ''), `${lines.length} lines`);
  assert.deepEqual(unfenced(text).split('\n').filter(l => /^##? /.test(l)), PARTS);
}
/** One part's text, from its heading to the next of its level or higher. */
const partOf = (text: string, heading: string) => { const at = text.indexOf(`\n${heading}\n`) + 1 || (text.startsWith(`${heading}\n`) ? 0 : -1); assert.ok(at >= 0, heading); const next = text.slice(at + heading.length).search(/\n##? /); return text.slice(at, next < 0 ? undefined : at + heading.length + next); };

const imagesOf = (text: string) => [...[...text.matchAll(/!\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g)].map(m => ({ src: m[2], alt: m[1] })), ...[...text.matchAll(/<img\b[^>]*>/gi)].map(m => ({ src: /\bsrc="([^"]*)"/i.exec(m[0])?.[1] ?? '', alt: /\balt="([^"]*)"/i.exec(m[0])?.[1] ?? '' }))];
const relative = (target: string) => !/^[a-z][a-z0-9+.-]*:|^\/\//i.test(target);
const linksOf = (text: string) => [...[...unfenced(text).matchAll(/\]\(([^)\s]+)[^)]*\)/g)].map(m => m[1]), ...[...unfenced(text).matchAll(/\b(?:src|href)="([^"]+)"/gi)].map(m => m[1])].filter(relative);
const slug = (heading: string) => heading.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').trim().replace(/\s+/g, '-');
const headings = (text: string) => unfenced(text).split('\n').filter(l => /^#{1,6} /.test(l)).map(l => l.replace(/^#+ /, ''));
/** Each relative link and image of `file`'s text stands, with its heading when it names one. */
function checkLinks(file: string, text: string) {
  const dir = join(ROOT, file, '..');
  for (const link of linksOf(text)) {
    const [path, part] = link.split('#');
    const target = path ? join(dir, path) : join(ROOT, file);
    assert.ok(existsSync(target), `${file} links ${link}, which isn't there`);
    if (part) assert.ok(headings(readFileSync(target, 'utf8')).some(h => slug(h) === part), `${file} links ${link}, whose heading isn't there`);
  }
}
const OLD_HEADINGS = ['# Nova', '## Run it', '### Watching Nova work', '### Pull requests', '### Auto mode', '### Verified done', '### The lead, for big tickets', '### How Nova writes to you', '### Nova improving itself', '### Practice and evaluation', '### Connectors', '### The newsletter', '### Your phone', '### Many tasks at once: the board, threads and briefs', '### Updating Nova', '### Keeping jobs short', '### The Mac app', '## How it is put together', '## Rules the code enforces', '## Tests', '## License'];
const DOCS = ['docs/how-it-works.md', 'docs/security.md', 'docs/updating.md', 'docs/mac-app.md', 'docs/phone.md'];

test('README.md is at most 300 lines and holds its 8 parts in order, and the checker fails a long one, a missing part and a swapped pair', () => {
  const text = read('README.md');
  checkParts(text);
  assert.throws(() => checkParts(`${text}${'\nx'.repeat(300)}`), /lines/);
  assert.throws(() => checkParts(text.replace('## Safety\n', '')));
  assert.throws(() => checkParts(text.replace('## Safety\n', '## Tmp\n').replace('## Quick start\n', '## Safety\n').replace('## Tmp\n', '## Quick start\n')));
  assert.throws(() => checkParts(`${text}\n## One more\n`));
});

test('each relative link and image stands, in README, CONTRIBUTING, SECURITY and the 5 docs, and the checker fails a bad one of each kind', () => {
  for (const f of ['README.md', 'CONTRIBUTING.md', 'SECURITY.md', ...DOCS]) checkLinks(f, read(f));
  for (const bad of ['[a](docs/none.md)', '![a](docs/media/none.png)', '<img src="docs/media/none.png" alt="a">', '<a href="none.html">a</a>', '[a](README.md#no-such-part)', '[a](#no-such-part)']) assert.throws(() => checkLinks('README.md', `# Nova\n\n${bad}\n`), /isn't there/, bad);
  checkLinks('README.md', '# Nova\n\n[a](#nova) [b](https://example.com/none) [c](mailto:a@example.com)\n\n```\n[d](none.md)\n```\n');
});

/** What another task's branch brings: the docs name it now, and this pull request merges after that task. */
const BROUGHT_BY_ANOTHER_TASK = new Set(['src/publicgate.ts']);
/** Each source file a text names in backticks stands, so a doc can't claim code that isn't there. */
function checkNames(file: string, text: string) {
  for (const [, name] of text.matchAll(/`((?:src|roles|tools)\/[\w./-]+\.\w+)`/g)) assert.ok(existsSync(join(ROOT, name)) || BROUGHT_BY_ANOTHER_TASK.has(name), `${file} names ${name}, which isn't there`);
}
test('each source file the README, CONTRIBUTING, SECURITY and the 5 docs name stands, and the one another task brings is listed; the checker fails a name that is gone', () => {
  for (const f of ['README.md', 'CONTRIBUTING.md', 'SECURITY.md', ...DOCS]) checkNames(f, read(f));
  assert.throws(() => checkNames('a.md', 'See `src/no-such-file.ts`.'), /isn't there/);
  checkNames('a.md', 'See `src/config.ts`, `src/publicgate.ts` and `src/generated`, an example with no file.');
});

/** What a stranger reads first sends them to no file a public tree leaves out. The list itself may be left out too. */
function checkNoLeftOutFile(file: string, text: string, leftOut: string[]) {
  for (const name of leftOut) assert.ok(!text.includes(name), `${file} names ${name}, which a public tree leaves out`);
}
test('README, CONTRIBUTING and SECURITY name no file on public-exclude.txt, and the checker fails one that does', () => {
  const list = join(ROOT, 'public-exclude.txt');
  const leftOut = existsSync(list) ? readFileSync(list, 'utf8').split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#')) : [];
  for (const f of ['README.md', 'CONTRIBUTING.md', 'SECURITY.md']) checkNoLeftOutFile(f, read(f), leftOut);
  assert.throws(() => checkNoLeftOutFile('a.md', 'Work is in `docs/left-out.md`.', ['docs/left-out.md']), /leaves out/);
});

test("the docs' evaluation line names the file the code reads, and the checker fails another", () => {
  const set = /EVAL_SET = '([^']+)'/.exec(read('src/practice.ts'))?.[1] ?? '';
  const says = (text: string) => assert.ok(text.includes(`past tickets, \`${set}\``), 'the evaluation reads what src/practice.ts reads');
  says(read('docs/how-it-works.md'));
  assert.throws(() => says('redoes a fixed set of past tickets, `~/.nova/evals/tasks.json`, one at a time'), /what src\/practice\.ts reads/);
});

test("the example config names no Claude program: README's first start and a key both run on the copy npm ci installs", () => {
  assert.equal(JSON.parse(read('nova.config.example.json')).claudePath, undefined);
  assert.match(partOf(read('README.md'), '## Login and cost'), /On a key you don't need Claude Code installed/);
});

test('README links each of the 5 docs files', () => {
  const links = new Set(linksOf(read('README.md')));
  for (const f of DOCS) assert.ok(links.has(f), f);
});

test('each heading of the old README stands in the new README or in a file under docs/, and the checker fails one that is gone', () => {
  const found = (heads: string[]) => OLD_HEADINGS.filter(h => !heads.includes(h.replace(/^#+ /, '')));
  assert.equal(OLD_HEADINGS.length, 21);
  const all = ['README.md', ...DOCS, ...readdirSync(join(ROOT, 'docs')).filter(f => f.endsWith('.md')).map(f => `docs/${f}`)];
  assert.deepEqual(found(all.flatMap(f => headings(read(f)))), []);
  assert.deepEqual(found(all.flatMap(f => headings(read(f))).filter(h => h !== 'Connectors')), ['### Connectors']);
  for (const stays of ['Nova', 'License']) assert.ok(headings(read('README.md')).includes(stays), stays);
  assert.equal(new Set(DOCS.flatMap(f => headings(read(f)))).has('Rules the code enforces'), true);
});

test("README's license part keeps the old paragraph whole", () => {
  assert.match(partOf(read('README.md'), '## License'), /\nCopyright © 2026 [^.]+\. Nova is free software under the MIT License: see \[LICENSE\]\(LICENSE\)\. It runs on Anthropic's Claude Agent SDK, which this license doesn't cover: its use is subject to Anthropic's terms\.\n/);
});

const MEDIA = 'docs/media';
const THE_DATA_URI = /\bdata:(?:[\w.+-]+\/[\w.+-]+)?[;,]/i;
/** The SVG: it moves by itself, and it holds no script, no outside link and nothing inlined. */
function checkSvg(text: string) {
  assert.match(text, /@keyframes\s+\w|<animate/, 'it moves');
  assert.match(text, /<title\b[^>]*>[^<]+<\/title>/, 'it says what it is');
  const body = text.replace(/\bxmlns="[^"]*"/g, '');
  assert.doesNotMatch(body, /<script/i, 'a script');
  assert.doesNotMatch(body, /\son\w+\s*=/i, 'a handler');
  assert.doesNotMatch(body, /https?:|\/\/[a-z]|@import|<image\b|<foreignObject/i, 'an outside link');
  assert.doesNotMatch(body, /\b(?:xlink:)?href\s*=\s*["'](?!#)/i, 'an outside link');
  assert.doesNotMatch(body, /url\(\s*["']?(?!#)/i, 'an outside link');
  assert.doesNotMatch(body, THE_DATA_URI, 'a data URI');
  assert.doesNotMatch(body, /base64/i, 'base64');
}
/** What the README shows: each image's file and alt text, with no logo or badge from anywhere else. */
function checkImages(text: string) {
  const images = imagesOf(text);
  assert.ok(images.length);
  for (const { src, alt } of images) {
    assert.ok(alt.trim().length >= 10, `${src} has no alt text`);
    assert.ok(src.startsWith(`${MEDIA}/`), `${src} comes from outside ${MEDIA}`);
  }
  assert.doesNotMatch(text, THE_DATA_URI, 'a data URI');
  assert.doesNotMatch(text, /shields\.io|badge|logo/i, 'a badge or a logo');
}

test('the media: an animated hero and demo, an animated SVG, 3 or more still screens, within their sizes, each with alt text, and nothing inlined', () => {
  const readme = read('README.md'), inPart = (heading: string) => imagesOf(partOf(readme, heading)).map(i => i.src);
  checkImages(readme);
  assert.deepEqual(inPart('# Nova').filter(s => s.endsWith('hero.png')).length, 1, 'the hero, in its part');
  const shown = inPart('## See it work');
  assert.equal(shown[0], `${MEDIA}/demo.png`, 'the demo, first in its part');
  assert.deepEqual(inPart('## How a task runs'), [`${MEDIA}/how-a-task-runs.svg`]);

  for (const f of [`${MEDIA}/hero.png`, `${MEDIA}/demo.png`]) assert.ok(checkPng(readFileSync(join(ROOT, f)), f).frames > 1, `${f} is animated`);
  const stills = shown.slice(1);
  assert.ok(stills.length >= 3, `${stills.length} still screens`);
  for (const f of stills) assert.equal(checkPng(readFileSync(join(ROOT, f)), f).frames, 1, `${f} is a still`);
  checkSvg(read(`${MEDIA}/how-a-task-runs.svg`));

  const files = readdirSync(join(ROOT, MEDIA)), sizes = files.map(f => lstatSync(join(ROOT, MEDIA, f)).size);
  files.forEach((f, i) => assert.ok(sizes[i] <= 3_000_000, `${f} is ${sizes[i]} bytes`));
  assert.ok(sizes.reduce((a, b) => a + b, 0) <= 10_000_000, 'at most 10 MB in all');
  // what is committed is what shows: nothing lies in the folder unread
  assert.deepEqual(files.map(f => `${MEDIA}/${f}`).sort(), imagesOf(readme).map(i => i.src).sort());
  for (const f of ['README.md', ...DOCS, 'CONTRIBUTING.md', 'SECURITY.md']) assert.doesNotMatch(read(f), THE_DATA_URI, f);
});

test('frames.mjs writes one plain PNG for each frame of the real hero and demo, as many as acTL counts', () => {
  for (const name of ['hero', 'demo']) {
    const folder = join(tmp, `frames-${name}`), { frames, width, height } = checkPng(readFileSync(join(ROOT, MEDIA, `${name}.png`)));
    const r = spawnSync(process.execPath, [join(TOOL, 'frames.mjs'), join(ROOT, MEDIA, `${name}.png`), folder], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const written = readdirSync(folder).sort();
    assert.equal(written.length, frames, name);
    assert.deepEqual(checkPng(readFileSync(join(folder, written.at(-1)!)), written.at(-1)), { width, height, frames: 1 });
  }
});

test('the media checkers fail each bad sample', () => {
  const svg = read(`${MEDIA}/how-a-task-runs.svg`), dataUri = `${'da'}${'ta'}:image/png;${'base'}64,AAAA`;
  checkSvg(svg);
  for (const [what, bad] of Object.entries({
    'no motion': svg.replace(/@keyframes/g, 'x-frames'), 'a script': svg.replace('</svg>', '<script>go()</script></svg>'), 'a handler': svg.replace('<title', '<g onclick="go()"/><title'), 'an outside image': svg.replace('</svg>', '<image href="https://example.com/a.png"/></svg>'),
    'an outside font': svg.replace('<style>', '<style>@import url(a.css);'), 'an outside link': svg.replace('</svg>', '<a href="other.svg"><g/></a></svg>'), 'an inlined image': svg.replace('</svg>', `<image href="${dataUri}"/></svg>`), 'no title': svg.replace(/<title[\s\S]*?<\/title>/, ''),
  })) assert.throws(() => checkSvg(bad), Error, what);
  checkImages('<img src="docs/media/a.png" alt="A picture of a thing">\n');
  for (const bad of ['<img src="docs/media/a.png">', '<img src="docs/media/a.png" alt="">', '![](docs/media/a.png)', '<img src="https://example.com/logo.png" alt="A picture of a thing">', '![Claude logo](docs/media/logo.png)', `<img src="${dataUri}" alt="A picture of a thing">`, '<img src="docs/media/a.png" alt="A picture of a thing">\n![build badge](docs/media/badge.png)']) assert.throws(() => checkImages(bad), Error, bad);
  assert.throws(() => checkParts('# Nova\n'));
});

function checkLogin(part: string) {
  const key = part.search(/API key/), login = part.search(/`claude` login/);
  assert.ok(key >= 0 && login >= 0 && key < login, 'the API key before the person\'s own `claude` login');
  assert.ok(part.includes('(https://code.claude.com/docs/en/legal-and-compliance)'), "Anthropic's page");
  assert.match(part, /Nova is not affiliated with Anthropic/);
  assert.match(part, /runs Claude Code/);
  assert.match(part, /each person brings their own key or login/);
  assert.match(part, /Nova offers no Claude sign-in/);
  assert.match(part, /outside Nova/);
  assert.match(part, /Each run costs money or usage/);
  assert.match(part, /Automations start paused/);
}

test("README's login text names the API key first, links Anthropic's page, says Nova isn't affiliated and that a run costs, and the checker fails without each", () => {
  const part = partOf(read('README.md'), '## Login and cost');
  checkLogin(part);
  const swapped = part.replace('**An Anthropic API key.**', '**Tmp.**').replace('**Your own `claude` login.**', '**An Anthropic API key.**').replace('**Tmp.**', '**Your own `claude` login.**').replace(/Set `"auth": "apiKey"`[^\n]*/, 'Bring it.');
  assert.throws(() => checkLogin(swapped), /before the person/);
  for (const [gone, by] of [['https://code.claude.com/docs/en/legal-and-compliance', 'https://example.com'], ['not affiliated with', 'works with'], ['costs money or usage', 'is free'], ['Automations start paused', 'Automations run'], ['offers no Claude sign-in', 'signs you in']]) assert.throws(() => checkLogin(part.replace(gone, by)), Error, gone);
});

test('README says the screens are invented, the safety sentence as its expert wrote it, the platform and what is not tested, and nothing that suggests Anthropic stands behind it', () => {
  const readme = read('README.md');
  assert.match(partOf(readme, '## See it work'), /Every screen in these images uses invented data, and no model ran/);
  assert.ok(partOf(readme, '## Safety').includes(SAFETY), "the hard stops' expert's words");
  const start = partOf(readme, '## Quick start');
  assert.match(start, /macOS with Node 24 or later/);
  assert.match(start, /Linux and Windows aren't tested/);
  assert.ok(start.includes(`https://github.com/${DEFAULT_REPO}.git`), 'where to clone');
  assert.match(start, /nothing starts until you press Start/);
  for (const part of ['## Contributing']) for (const f of ['CONTRIBUTING.md', 'SECURITY.md']) assert.ok(partOf(readme, part).includes(`(${f})`), f);
  assert.doesNotMatch(readme, /(?:built|made|endorsed|backed|powered) by (?:Anthropic|Claude)|partner(?:ed|ship)? with Anthropic|official/i);
  assert.doesNotMatch(readme, /trust-backlog|private repositor|public copy/, 'the README stays for strangers');
});
