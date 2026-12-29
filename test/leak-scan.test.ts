// The leak scan (tools/leak-scan.mjs) on trees planted for it: it fails on a private word wherever it hides, on a key's or
// an address's shape, and on anything it can't read, and an allowed value covers that exact token and nothing near it.
// Every private word here is invented, and every shape is built at run time, since the scan reads this file too.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, crc32, deflateRawSync, deflateSync, gzipSync } from 'node:zlib';

const { isProtected } = await import('../src/improve.ts');

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TOOL = join(ROOT, 'tools', 'leak-scan.mjs');
const REAL_ALLOW = JSON.parse(readFileSync(join(ROOT, 'public-allow.json'), 'utf8'));
const asRoot = process.getuid?.() === 0;

// shapes, built here so no line of this file is one
const ANTHROPIC_KEY = ['sk', 'ant', 'api03', 'Qw7'.repeat(12)].join('-');
const GITHUB_TOKEN = `ghp${'_'}${'aB3'.repeat(12)}`;
const OAUTH_TOKEN = `gho${'_'}${'cD4'.repeat(12)}`;
const FINE_TOKEN = `github${'_pat_'}${'eF5'.repeat(12)}`;
const AWS_KEY = `AKIA${'Q7XW'.repeat(4)}`;
const SLACK_TOKEN = `xoxb${'-'}${'12345-'.repeat(3)}abc`;
const PEM = `-----BEGIN RSA ${'PRIVATE'} KEY-----\n${'MIIE'.repeat(12)}\n-----END RSA ${'PRIVATE'} KEY-----\n`;
const PRIVATE_EMAIL = ['jane.doe', 'privatecorp.com'].join('@');
const HOME_FOLDER = ['', 'Users', 'janedoe', 'code'].join('/');
const TAILNET_HOST = ['janes-mac', 'tail9f3a2', 'ts', 'net'].join('.');
const OWN_WORD = ['zi', 'ad'].join('');
const OWN_NAME = OWN_WORD[0].toUpperCase() + OWN_WORD.slice(1);
const CONTEXT_LABEL = 'Plain Work';

/** The private names of a live config: all invented. */
const CONFIG = {
  novaAccount: 'lights', accounts: { lights: { label: 'Northern Lights' } },
  contexts: { harbourco: { label: 'Harbour Co', linear: 'ZZQ' } },
  projects: { zephyrine_app: { label: 'Zephyrine', path: '/opt/secretplace/zephyrine', repo: 'zeph-org/zephyrine-site', accounts: ['lights'], context: 'harbourco' } },
  remote: { sessions: [{ name: 'Marlowe VM' }] },
  phone: { port: 4748, hosts: ['quillon.example-mesh.net'] },
  timeZone: 'Pacific/Rarotonga',
};

function novaHome(o: { config?: unknown; terms?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'nova-leak-home-'));
  if (o.config !== undefined) writeFileSync(join(dir, 'nova.config.json'), typeof o.config === 'string' ? o.config : JSON.stringify(o.config));
  if (o.terms !== undefined) writeFileSync(join(dir, 'public-terms.txt'), o.terms);
  return dir;
}
/** A checkout with these files tracked, whatever any ignore file says. */
function tree(files: Record<string, string | Buffer>) {
  const dir = mkdtempSync(join(tmpdir(), 'nova-leak-tree-'));
  execSync('git init -q -b main', { cwd: dir, stdio: 'pipe' });
  for (const [f, body] of Object.entries(files)) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), body); }
  execSync('git add -A -f', { cwd: dir, stdio: 'pipe' });
  return dir;
}
function run(cwd: string, env: NodeJS.ProcessEnv, args: string[]) {
  const r = spawnSync(process.execPath, [TOOL, ...args], { cwd, env, encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
/** The scan with this Nova home as all it knows: a checkout's own config, if it has one, doesn't come into it. */
const scan = (cwd: string, home: string, ...args: string[]) => run(cwd, { ...process.env, NOVA_HOME: home, NOVA_CONFIG: join(home, 'nova.config.json') }, args);
const withConfig = () => novaHome({ config: CONFIG });
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const allowList = (o: Record<string, unknown>) => JSON.stringify(o);
/** One scan over many images, each a file of its own: its code, and what it said of each, by the name given here. */
function scanEach(images: Record<string, Buffer>, home: string) {
  const names = Object.keys(images);
  const r = scan(tree(Object.fromEntries(names.map((n, i) => [`f${i}.img`, images[n]]))), home);
  return { code: r.code, out: r.out, said: names.map((n, i) => [n, r.out.split('\n').filter(l => l.startsWith(`f${i}.img`)).join('\n')] as const) };
}

/** A PNG of these chunks around one IDAT, each with its checksum, and what follows its end. */
function png(chunks: [string, Buffer][], after = Buffer.alloc(0)) {
  const chunk = ([name, data]: [string, Buffer]) => {
    const head = Buffer.alloc(4), crc = Buffer.alloc(4), body = Buffer.concat([Buffer.from(name, 'latin1'), data]);
    head.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([head, body, crc]);
  };
  const ihdr = Buffer.from('00000001000000010806000000', 'hex');
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), ...([['IHDR', ihdr], ...chunks, ['IDAT', deflateSync(Buffer.alloc(5))], ['IEND', Buffer.alloc(0)]] as [string, Buffer][]).map(chunk), after]);
}
const nul = Buffer.from([0]);
/** A small TIFF, as an Exif block is: its header and one list of these tags, each [tag, type, value], then what follows. */
function tiff(tags: [number, number, Buffer][], after = Buffer.alloc(0)) {
  const list = Buffer.alloc(2 + 12 * tags.length + 4), values: Buffer[] = [];
  let at = 8 + list.length;
  list.writeUInt16BE(tags.length);
  tags.forEach(([tag, type, value], i) => {
    const e = 2 + 12 * i;
    list.writeUInt16BE(tag, e);
    list.writeUInt16BE(type, e + 2);
    list.writeUInt32BE(value.length / ({ 3: 2, 4: 4, 5: 8 }[type] ?? 1), e + 4);
    if (value.length <= 4) { value.copy(list, e + 8); return; }
    list.writeUInt32BE(at, e + 8);
    values.push(value);
    at += value.length;
  });
  return Buffer.concat([Buffer.from('4d4d002a00000008', 'hex'), list, ...values, after]);
}
const DESCRIPTION = 0x010e, AUTHOR = 0x9c9d, USER_COMMENT = 0x9286;
/** An Exif block with its word in the list of tags Exif's own pointer names, as real ones keep theirs. */
function exifList(word: string) {
  const value = Buffer.concat([Buffer.from('ASCII'), nul, nul, nul, Buffer.from(word)]);
  const second = Buffer.alloc(2 + 12 + 4);
  second.writeUInt16BE(1);
  second.writeUInt16BE(USER_COMMENT, 2);
  second.writeUInt16BE(7, 4);
  second.writeUInt32BE(value.length, 6);
  second.writeUInt32BE(26 + second.length, 10);
  return Buffer.concat([Buffer.from('4d4d002a00000008', 'hex'), Buffer.from('00018769000400000001' + '0000001a' + '00000000', 'hex'), second, value]);
}
/** An Exif block saying this word, as a tool writes it. */
const exif = (word: string | Buffer) => tiff([[DESCRIPTION, 2, Buffer.concat([Buffer.from(word), nul])], [0x0112, 3, Buffer.from([0, 1])]]);
/** A colour profile of these tags, each [its signature, its bytes], then what follows them. */
function iccProfile(tags: [string, Buffer][], after = Buffer.alloc(0)) {
  const head = Buffer.alloc(128), table = Buffer.alloc(4 + 12 * tags.length);
  let at = head.length + table.length;
  table.writeUInt32BE(tags.length);
  tags.forEach(([signature, value], i) => {
    table.write(signature, 4 + 12 * i, 'latin1');
    table.writeUInt32BE(at, 8 + 12 * i);
    table.writeUInt32BE(value.length, 12 + 12 * i);
    at += value.length;
  });
  head.writeUInt32BE(at + after.length);
  head.write('acsp', 36);
  return Buffer.concat([head, table, ...tags.map(([, value]) => value), after]);
}
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
/** A tag of a colour profile: its type, four empty bytes, and what it holds. */
const iccTag = (type: string, ...bytes: Buffer[]) => Buffer.concat([Buffer.from(type, 'latin1'), Buffer.alloc(4), ...bytes]);
/** A colour profile with these bytes as its copyright's words. */
const icc = (bytes: Buffer) => iccProfile([['cprt', iccTag('text', bytes)]]);
/** A profile's name in UTF-16, with its one record saying which language. */
const iccMluc = (words: Buffer) => iccTag('mluc', u32(1), u32(12), Buffer.from('enUS'), u32(words.length), u32(28), words);
const utf16be = (words: string) => Buffer.from(words, 'utf16le').swap16();
/** A profile's name as version 2 writes it: ASCII, then UTF-16, then Mac's own 67 bytes. */
const iccDesc = (ascii: Buffer, unicode = Buffer.alloc(0)) => iccTag('desc', u32(ascii.length), ascii, u32(0), u32(unicode.length / 2), unicode, Buffer.alloc(70));
const pngChunks = (word: string): Record<string, Buffer> => ({
  tEXt: png([['tEXt', Buffer.concat([Buffer.from('Comment'), nul, Buffer.from(word)])]]),
  zTXt: png([['zTXt', Buffer.concat([Buffer.from('Comment'), nul, nul, deflateSync(Buffer.from(word))])]]),
  iTXt: png([['iTXt', Buffer.concat([Buffer.from('Title'), nul, nul, nul, Buffer.from('en'), nul, nul, Buffer.from(word)])]]),
  'compressed iTXt': png([['iTXt', Buffer.concat([Buffer.from('Title'), nul, Buffer.from([1, 0]), Buffer.from('en'), nul, nul, deflateSync(Buffer.from(word))])]]),
  eXIf: png([['eXIf', exif(word)]]),
  iCCP: png([['iCCP', Buffer.concat([Buffer.from('Profile'), nul, nul, deflateSync(icc(Buffer.from(word)))])]]),
});

/** Noise, the same on every run: what an image's compressed pixels look like to anything that reads them. */
function noise(size: number) {
  const out = Buffer.alloc(size);
  for (let i = 0, x = 2463534242; i < size; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; out[i] = x & 0xff; }
  return out;
}
const FIVE_MB = 5 * 1024 * 1024;

/** One JPEG segment: its marker, its size and what it holds. */
function segment(marker: number, data: Buffer) {
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(data.length + 2, 2);
  return Buffer.concat([head, data]);
}
const COM = (word: string | Buffer) => segment(0xfe, Buffer.from(word));
const XMP_HEAD = Buffer.concat([Buffer.from('http://ns.adobe.com/xap/1.0/'), nul]);
const jpegXmp = (word: string | Buffer) => segment(0xe1, Buffer.concat([XMP_HEAD, Buffer.from(word)]));
const jpegExif = (block: Buffer) => segment(0xe1, Buffer.concat([Buffer.from('Exif'), nul, nul, block]));
const jpegIcc = (profile: Buffer) => segment(0xe2, Buffer.concat([Buffer.from('ICC_PROFILE'), nul, Buffer.from([1, 1]), profile]));
/** A Photoshop segment, as macOS writes one: these values, each in a block of its own. */
const jpegPhotoshop = (...values: Buffer[]) => segment(0xed, Buffer.concat([Buffer.from('Photoshop 3.0'), nul, ...values.map((v, i) => {
  const size = Buffer.alloc(4);
  size.writeUInt32BE(v.length);
  return Buffer.concat([Buffer.from('8BIM'), Buffer.from([4, i]), Buffer.alloc(2), size, v, v.length % 2 ? nul : Buffer.alloc(0)]);
})]));
/** IPTC's records for a Photoshop segment: its marker, two numbers, a size and what it says. */
const iptc = (word: string | Buffer) => {
  const text = Buffer.from(word), size = Buffer.alloc(2);
  size.writeUInt16BE(text.length);
  return Buffer.concat([Buffer.from('1c020000020004', 'hex'), Buffer.from('1c0250', 'hex'), size, text]);
};
/** A quantisation table of 64 values, none of them zero, as a word in a table can be. */
const dqt = (values: string | Buffer = Buffer.alloc(64, 1), head = 0) => Buffer.concat([Buffer.from([head]), Buffer.from(typeof values === 'string' ? values.padEnd(64) : values)]);
/** A Huffman table of these symbols, each with a 16-bit code. */
function dht(symbols: Buffer, head = 0) {
  const counts = Buffer.alloc(16);
  counts[15] = symbols.length;
  return Buffer.concat([Buffer.from([head]), counts, symbols]);
}
/** A JPEG: JFIF's mark, these segments, its tables and frame, one scan of these pixels, its end, and what follows that. */
function jpeg(segments: Buffer[] = [], pixels = Buffer.from([0x12, 0xff, 0, 0x34, 0xff, 0xd3, 0x56]), after = Buffer.alloc(0)) {
  return Buffer.concat([
    Buffer.from('ffd8', 'hex'), segment(0xe0, Buffer.concat([Buffer.from('JFIF'), Buffer.from('00010100004800480000', 'hex')])), ...segments,
    segment(0xdb, dqt()), segment(0xc0, Buffer.from('080001000101011100', 'hex')), segment(0xc4, Buffer.concat([nul, Buffer.from([1]), Buffer.alloc(15), nul])),
    segment(0xda, Buffer.from('010100003f00', 'hex')), pixels, Buffer.from('ffd9', 'hex'), after,
  ]);
}
/** Noise as a scan holds it, with no marker in it, and a stuffed byte and a restart to step over. */
const scanNoise = () => Buffer.concat([Buffer.from([0xff, 0, 0xff, 0xd3]), noise(FIVE_MB).map(b => (b === 0xff ? 0xfe : b))]);

/** A GIF's blocks of data: each at most 255 bytes, then an empty one. */
function subBlocks(data: Buffer, size = 255) {
  const out: Buffer[] = [];
  for (let at = 0; at < data.length; at += size) { const part = data.subarray(at, at + size); out.push(Buffer.from([part.length]), part); }
  return Buffer.concat([...out, nul]);
}
const gifExtension = (label: number, ...blocks: Buffer[]) => Buffer.concat([Buffer.from([0x21, label]), ...blocks]);
const gifComment = (word: string | Buffer, size = 255) => gifExtension(0xfe, subBlocks(Buffer.from(word), size));
const gifApplication = (word: string | Buffer) => gifExtension(0xff, Buffer.from([11]), Buffer.from('MAKERAPP1.0'), subBlocks(Buffer.from(word)));
const gifPlainText = (word: string | Buffer) => gifExtension(0x01, Buffer.from([12]), Buffer.alloc(12), subBlocks(Buffer.from(word)));
/** A GIF: its screen and two colours, these extensions, one frame with its own two colours and these pixels, its end, and what follows that. */
function gif(extensions: Buffer[] = [], pixels = Buffer.from([1, 2, 3]), after = Buffer.alloc(0)) {
  return Buffer.concat([
    Buffer.from('GIF89a'), Buffer.from('01000100800000', 'hex'), Buffer.from('000000ffffff', 'hex'), ...extensions,
    gifExtension(0xf9, Buffer.from('040000000000', 'hex')), Buffer.from('2c000000000100010080', 'hex'), Buffer.from('000000ffffff', 'hex'), Buffer.from([2]), subBlocks(pixels), Buffer.from([0x3b]), after,
  ]);
}

/** One chunk of a RIFF file, padded to an even size. */
function riff(name: string, data: Buffer) {
  const head = Buffer.alloc(8);
  head.write(name, 'latin1');
  head.writeUInt32LE(data.length, 4);
  return Buffer.concat([head, data, data.length % 2 ? nul : Buffer.alloc(0)]);
}
/** A WebP of these chunks, and what follows its end. */
function webp(chunks: Buffer[] = [riff('VP8 ', Buffer.from([1, 2, 3]))], after = Buffer.alloc(0)) {
  const body = Buffer.concat([Buffer.from('WEBP'), ...chunks]), head = Buffer.alloc(8);
  head.write('RIFF', 'latin1');
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body, after]);
}
const VP8X = riff('VP8X', Buffer.alloc(10)), ANIM = riff('ANIM', Buffer.alloc(6));
const animatedWebp = (pixels: Buffer, ...chunks: Buffer[]) => webp([VP8X, ANIM, riff('ANMF', Buffer.concat([Buffer.alloc(16), riff('ALPH', Buffer.from([7])), riff('VP8L', pixels)])), ...chunks]);
/** An animated PNG: one frame in IDAT, and another in fdAT with these pixels. */
const apng = (pixels: Buffer, ...chunks: [string, Buffer][]) => png([['acTL', Buffer.alloc(8)], ['fcTL', Buffer.alloc(26)], ['fdAT', pixels], ['fcTL', Buffer.alloc(26)], ...chunks]);

// ---------- each planted fixture exits 1 ----------

test('a project name in text exits 1, at its file and line, with the term masked', () => {
  const r = scan(tree({ 'notes.md': `first line\nWe shipped zephyrine_app today.\n` }), withConfig());
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^notes\.md:2: /m);
  assert.doesNotMatch(r.out, /zephyrine/i, 'the term never goes out in clear');
});

test("each kind of value in the live config is a term: project keys, labels and repos, contexts, account labels, sessions, hosts and the time zone's city", () => {
  for (const said of ['zephyrine', 'ZEPHYRINE_APP', 'zeph-org', 'zephyrine-site', '/opt/secretplace/zephyrine', 'harbourco', 'Harbour Co', 'harbour_co', 'Northern Lights', 'Marlowe VM', 'marlowe-vm', 'quillon.example-mesh.net', 'Rarotonga', 'ZZQ-12']) {
    const r = scan(tree({ 'a.txt': `see ${said} there\n` }), withConfig());
    assert.equal(r.code, 1, `${said}: ${r.out}`);
    assert.ok(!r.out.includes(said), said);
  }
});

test('a project name in a file name exits 1, with the path masked', () => {
  const r = scan(tree({ 'docs/zephyrine-plan.md': 'nothing private in here\n' }), withConfig());
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /\(its name\)/);
  assert.doesNotMatch(r.out, /zephyrine/i);
});

test("a project name in a PNG's metadata exits 1, in plain or compressed text", () => {
  for (const [where, image] of Object.entries(pngChunks('made for zephyrine_app'))) {
    const r = scan(tree({ 'web/icon.png': image }), withConfig());
    assert.equal(r.code, 1, `${where}: ${r.out}`);
    assert.match(r.out, /web\/icon\.png \(PNG /, where);
    assert.doesNotMatch(r.out, /zephyrine/i, where);
  }
  // and the same images with no private word pass, so it is the word that fails them
  for (const [where, image] of Object.entries(pngChunks('made in Inkscape'))) assert.equal(scan(tree({ 'web/icon.png': image }), withConfig()).code, 0, where);
});

test('a private word in the metadata of any other image it reads exits 1, in either form its strings take', () => {
  for (const enc of ['latin1', 'utf16le'] as const) {
    const r = scan(tree({ 'web/photo.jpg': jpeg([COM(Buffer.from('author zephyrine', enc))]) }), withConfig());
    assert.equal(r.code, 1, `${enc}: ${r.out}`);
    assert.match(r.out, /\(JPEG COM\)/);
  }
});

test('each key and token shape, a private key and a private email exit 1, masked, with no config at all', () => {
  for (const [name, value] of Object.entries({ ANTHROPIC_KEY, GITHUB_TOKEN, OAUTH_TOKEN, FINE_TOKEN, AWS_KEY, SLACK_TOKEN, PRIVATE_EMAIL })) {
    const r = scan(tree({ 'src/a.ts': `const x = '${value}';\n` }), novaHome());
    assert.equal(r.code, 1, `${name}: ${r.out}`);
    assert.match(r.out, /^src\/a\.ts:1: /m, name);
    assert.ok(!r.out.includes(value), `${name} goes out masked`);
  }
  const r = scan(tree({ 'keys/id_rsa': PEM }), novaHome());
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /a private key/);
  assert.equal(scan(tree({ 'src/a.ts': `// a line that opens with -----BEGIN ${'PRIVATE'} KEY----- marks a key\n` }), novaHome()).code, 0, 'a mention of the header holds no key');
  assert.equal(scan(tree({ 'src/a.ts': `const pem = "-----BEGIN RSA ${'PRIVATE'} KEY-----\\n${'MIIE'.repeat(12)}\\n";\n` }), novaHome()).code, 1, 'a key in a string, with its newlines escaped');
});

test('a /Users/<name> path and a tailnet host exit 1, masked', () => {
  for (const value of [HOME_FOLDER, TAILNET_HOST]) {
    const r = scan(tree({ 'a.txt': `at ${value} today\n` }), novaHome());
    assert.equal(r.code, 1, r.out);
    assert.ok(!r.out.includes(value));
  }
});

test('noreply, example addresses and the login in a URL are no private email', () => {
  for (const line of [['noreply', 'anthropic.com'], ['12+sam', 'users.noreply.github.com'], ['sam', 'example.com'], ['sam', 'mail.example.org'], ['sam', 'globex.example'], ['a', 'b.test']].map(p => p.join('@'))) {
    assert.equal(scan(tree({ 'a.txt': `${line}\n` }), novaHome()).code, 0, line);
  }
  assert.equal(scan(tree({ 'a.txt': `https://user:${['secret', 'host.io'].join('@')}/x\n` }), novaHome()).code, 0, 'a URL\'s login');
  for (const line of [`mailto:${PRIVATE_EMAIL}`, `https://site.io/u/${PRIVATE_EMAIL}`, `email:${PRIVATE_EMAIL}`]) assert.equal(scan(tree({ 'a.txt': `${line}\n` }), novaHome()).code, 1, line);
  for (const line of [['jane.noreply', 'privatecorp.com'], ['noreply.jane', 'privatecorp.com'], ['jane', 'noreply-corp.com'], ['jos\u00e9', 'privatecorp.com'], ['jane', 'm\u00fcnchen-corp.de']].map(p => p.join('@'))) assert.equal(scan(tree({ 'a.txt': `${line}\n` }), novaHome()).code, 1, line);
});

test("a file it can't read exits 1: no permission, gone from the disk, a submodule, an archive or a PDF", { skip: asRoot ? 'root reads everything' : false }, () => {
  const locked = tree({ 'a.txt': 'fine\n', 'secret.txt': 'fine\n' });
  chmodSync(join(locked, 'secret.txt'), 0o000);
  const r = scan(locked, novaHome());
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^secret\.txt: can't be read \(EACCES\)/m);
  const gone = tree({ 'a.txt': 'fine\n', 'b.txt': 'fine\n' });
  rmSync(join(gone, 'b.txt'));
  assert.equal(scan(gone, novaHome()).code, 1, 'tracked, but not on the disk');
  const sub = tree({ 'a.txt': 'fine\n' });
  execSync(`git update-index --add --cacheinfo 160000,${'1'.repeat(40)},vendor`, { cwd: sub, stdio: 'pipe' });
  assert.equal(scan(sub, novaHome()).code, 1, 'a submodule it has no files of');
  for (const [name, head] of Object.entries({ 'a.gz': '1f8b0800', 'a.zip': '504b0304', 'a.pdf': '255044462d312e34' })) assert.equal(scan(tree({ [name]: Buffer.from(head, 'hex') }), novaHome()).code, 1, name);
  assert.equal(scan(tree({ 'a.png': png([]).subarray(0, 40) }), novaHome()).code, 1, 'a PNG cut short');
  assert.equal(scan(tree({ 'a.png': png([['zTXt', Buffer.concat([Buffer.from('Comment'), nul, nul, Buffer.from('not deflated')])]]) }), novaHome()).code, 1, 'compressed text it can\'t inflate');
});

test('a term list committed by mistake exits 1 even with no terms loaded, and local data by name too', () => {
  for (const f of ['public-terms.txt', 'notes/public-terms.txt', 'Public-Terms.TXT', 'nova.config.json', 'secrets.json', 'push-key.json', 'token', 'nova.db']) {
    assert.equal(scan(tree({ [f]: 'nothing that looks private\n' }), novaHome()).code, 1, f);
  }
  assert.equal(scan(tree({ 'nova.config.example.json': '{}\n' }), novaHome()).code, 0, 'the example config is tracked on purpose');
});

// ---------- what the critic's first read found ----------

test('a term matches its own text whatever punctuation it holds, from the live config and from the terms file', () => {
  const fromConfig: [string, Record<string, unknown>][] = [
    ['Harbour & Sons', { projects: { h: { label: 'Harbour & Sons' } } }],
    ['Marlowe: VM', { remote: { sessions: [{ name: 'Marlowe: VM' }] } }],
    ["Sam O'Neil", { owner: "Sam O'Neil" }],
    ['Sam O\u2019Neil', { owner: 'Sam O\u2019Neil' }],
  ];
  for (const [said, cfg] of fromConfig) {
    const r = scan(tree({ 'a.txt': `see ${said} here\n` }), novaHome({ config: { timeZone: 'UTC', ...cfg } }));
    assert.equal(r.code, 1, `${said}: ${r.out}`);
    assert.ok(!r.out.includes(said), `${said} goes out masked`);
  }
  for (const term of ["O'Brien", 'Harbour, Inc', 'Maple (Ed)', 'Alder  ---  & Birch', 'Rowan + Ash', 'Ivy/Oak Ltd', 'Quince [Co]']) {
    const r = scan(tree({ 'a.txt': `see ${term} here\n` }), novaHome({ terms: `${term}\n` }));
    assert.equal(r.code, 1, `${term}: ${r.out}`);
    assert.ok(!r.out.includes(term), `${term} goes out masked`);
  }
  // and its other spellings, as before
  for (const said of ['harbour-sons', 'HARBOUR_SONS', 'harbour sons', 'HarbourSons', 'harbour  &  sons']) assert.equal(scan(tree({ 'a.txt': `${said}\n` }), novaHome({ terms: 'Harbour & Sons\n' })).code, 1, said);
  // and written the way a URL, a page or a string writes its punctuation
  for (const said of ['Harbour &amp; Sons', 'Harbour&#38;Sons', 'Harbour%20%26%20Sons', 'Harbour\\u0020Sons', 'Harbour\\x20Sons', 'Harbour\\nSons']) assert.equal(scan(tree({ 'a.txt': `${said}\n` }), novaHome({ terms: 'Harbour & Sons\n' })).code, 1, said);
  assert.equal(scan(tree({ 'a.txt': "O\\u2019Brien\n" }), novaHome({ terms: "O'Brien\n" })).code, 1, 'an escaped apostrophe');
  // the words apart are no hit: a word between them is another name
  assert.equal(scan(tree({ 'a.txt': 'the harbour and the sons\n' }), novaHome({ terms: 'Harbour & Sons\n' })).code, 0);
});

test('a phone host saved with its port is a term without it too', () => {
  const home = () => novaHome({ config: { timeZone: 'UTC', phone: { port: 4748, hosts: ['quillon.example-mesh.net:4748'] } } });
  for (const said of ['quillon.example-mesh.net', 'quillon.example-mesh.net:4748', 'https://QUILLON.example-mesh.net/x']) assert.equal(scan(tree({ 'a.txt': `at ${said} today\n` }), home()).code, 1, said);
});

test('a term in another Unicode form is the same term', () => {
  for (const [term, text] of [['Jos\u00e9 Luis', 'Jose\u0301 Luis'], ['Jose\u0301 Luis', 'Jos\u00e9 Luis']]) {
    assert.equal(scan(tree({ 'a.txt': `${text}\n` }), novaHome({ terms: `${term}\n` })).code, 1, text);
    assert.equal(scan(tree({ [`docs/${text}.md`]: 'fine\n' }), novaHome({ terms: `${term}\n` })).code, 1, `a file named ${text}`);
  }
});

test('a private key exits 1 in every form code holds one, and a mention of the header passes', () => {
  const header = `-----BEGIN RSA ${'PRIVATE'} KEY-----`, body = 'MIIE'.repeat(12);
  for (const [what, text] of Object.entries({
    'flush left': `${header}\n${body}\n`,
    'with CRLF': `${header}\r\n${body}\r\n`,
    'indented in YAML': `key: |\n  ${header}\n  ${body}\n`,
    'indented in a template string': `const k = \`\n      ${header}\n      ${body}\n    \`;\n`,
    'after one space': `${header} ${body}`,
    'with no separator': `${header}${body}`,
    'with an escaped newline': `"${header}\\n${body}\\n"`,
    'with a doubly escaped newline': `"${header}\\\\n${body}\\\\n"`,
    'across two strings': `const k = '${header}\\n' +\n  '${body}\\n';\n`,
    'encrypted, with its own header lines': `${header}\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,ABC\n\n${body}\n`,
    'an OpenSSH key': `-----BEGIN OPENSSH ${'PRIVATE'} KEY-----\n${body}\n`,
    'a PGP block': `-----BEGIN PGP ${'PRIVATE'} KEY BLOCK-----\nVersion: GnuPG v2\n\n${body}\n`,
  })) {
    const r = scan(tree({ 'keys.txt': text }), novaHome());
    assert.equal(r.code, 1, `${what}: ${r.out}`);
    assert.match(r.out, /a private key/, what);
    assert.ok(!r.out.includes(body), `${what} goes out masked`);
  }
  for (const text of [`// a file that opens with ${header} marks a key\n`, `'${header}'.repeat(3)\n`, `${header}\\n\${PEM}\\n\n`, `${header}\nabc\n`]) assert.equal(scan(tree({ 'a.ts': text }), novaHome()).code, 0, text);
});

test("a file that is neither text nor an image it can read exits 1, whatever it starts with, so a scan never passes what it couldn't see into", () => {
  const inside = pngChunks('made for zephyrine_app').zTXt;
  for (const [name, body] of Object.entries<Buffer>({
    'a zstd file': Buffer.concat([Buffer.from('28b52ffd', 'hex'), Buffer.from('zephyrine_app')]),
    'a RAR file': Buffer.concat([Buffer.from('526172211a0701', 'hex'), Buffer.alloc(8), deflateSync(Buffer.from('zephyrine_app'))]),
    'a woff2 font': Buffer.concat([Buffer.from('wOF2'), Buffer.from([0, 1, 0, 0]), deflateSync(Buffer.from('zephyrine_app'))]),
    'gzip data one byte in': Buffer.concat([Buffer.from([0x20]), gzipSync(Buffer.from('zephyrine_app'))]),
    'a PNG inside an icns': Buffer.concat([Buffer.from('icns'), Buffer.from([0, 0, 0, 0]), Buffer.from('ic09'), Buffer.from([0, 0, 0, 0]), inside]),
    'text in Latin-1': Buffer.from('caf\u00e9 and nothing private\n', 'latin1'),
    'text in UTF-16 with a mark': Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('nothing private\n', 'utf16le')]),
    'text in UTF-16 with no mark': Buffer.from('nothing private\n', 'utf16le'),
    'control bytes': Buffer.from('PK\u0003\u0004 and nothing private\n'),
    'a PNG by its name alone': Buffer.from('not one at all \u0001\n'),
  })) {
    const r = scan(tree({ 'a.bin': body }), withConfig());
    assert.equal(r.code, 1, `${name}: ${r.out}`);
    assert.match(r.out, /a\.bin: can't be read/, name);
  }
  // a PNG chunk it doesn't know may hold anything
  assert.equal(scan(tree({ 'a.png': png([['abCd', deflateSync(Buffer.from('zephyrine_app'))]]) }), withConfig()).code, 1, "a PNG chunk it doesn't know");
  // what it can read still passes when clean
  const clean = Buffer.from('nothing private here');
  for (const [name, body] of Object.entries<Buffer>({
    'a.jpg': jpeg([COM(clean)]),
    'a.gif': gif([gifComment(clean)]),
    'a.webp': webp([riff('VP8 ', Buffer.from([1, 2, 3])), riff('XMP ', clean)]),
    'a.png': png([['iDOT', Buffer.alloc(8)], ['tEXt', Buffer.concat([Buffer.from('Comment'), nul, clean])]]),
    'a.txt': Buffer.from('plain caf\u00e9, a tab\t, a form feed\f and CRLF\r\n'),
    'empty.txt': Buffer.alloc(0),
  })) {
    const r = scan(tree({ [name]: body }), withConfig());
    assert.equal(r.code, 0, `${name}: ${r.out}`);
  }
});

test('a private word in UTF-16 exits 1 in any image it can read, in either byte order, at either offset', () => {
  const word = 'by zephyrine_app';
  const be = (s: string) => Buffer.from(s, 'utf16le').swap16();
  const space = Buffer.from(' ');
  const forms: Record<string, Buffer> = {
    'UTF-16LE at an even offset': Buffer.from(word, 'utf16le'),
    'UTF-16LE at an odd offset': Buffer.concat([space, Buffer.from(word, 'utf16le')]),
    'UTF-16BE at an even offset': be(word),
    'UTF-16BE at an odd offset': Buffer.concat([space, be(word)]),
  };
  for (const [what, bytes] of Object.entries(forms)) {
    const r = scanEach({
      JPEG: jpeg([COM(bytes)]),
      GIF: gif([gifComment(bytes)]),
      WebP: webp([riff('VP8 ', Buffer.from([1])), riff('XMP ', bytes)]),
      'PNG eXIf': png([['eXIf', tiff([[AUTHOR, 1, bytes]])]]),
      'PNG tEXt': png([['tEXt', Buffer.concat([Buffer.from('Title'), nul, bytes])]]),
    }, withConfig());
    assert.equal(r.code, 1, `${what}: ${r.out}`);
    for (const [kind, line] of r.said) assert.match(line, /is a term from the live config/, `${kind}, ${what}: it read the word, and didn't just give up on the file`);
    assert.doesNotMatch(r.out, /zephyrine/i);
  }
  // a word that isn't ASCII: its NULs can't be stripped out, so these are read as what they are
  const term = 'Zephyr\u00efne';
  const r = scanEach(Object.fromEntries(Object.entries<Buffer>({
    'UTF-8': Buffer.from(term), 'Latin-1': Buffer.from(term, 'latin1'), 'UTF-16LE': Buffer.from(term, 'utf16le'), 'UTF-16LE, odd': Buffer.concat([space, Buffer.from(term, 'utf16le')]), 'UTF-16BE': be(term), 'UTF-16BE, odd': Buffer.concat([space, be(term)]),
  }).map(([what, bytes]) => [what, png([['eXIf', tiff([[AUTHOR, 1, bytes]])]])])), novaHome({ terms: `${term}\n` }));
  assert.equal(r.code, 1);
  for (const [what, line] of r.said) assert.match(line, /is a term from public-terms\.txt/, what);
});

// ---------- what the critic's second read found: an image is read by its parts ----------

test('a noisy image of 5 MB exits 0 in each form, since its pixels are never read, and exits 1 with a private word in its metadata', () => {
  const word = 'made for zephyrine_app', bytes = noise(FIVE_MB), pixels = scanNoise();
  const forms: Record<string, { clean: Buffer; planted: Buffer; says: RegExp }> = {
    GIF: { clean: gif([], bytes), planted: gif([gifComment(word)], bytes), says: /\(GIF comment\)/ },
    JPEG: { clean: jpeg([], pixels), planted: jpeg([COM(word)], pixels), says: /\(JPEG COM\)/ },
    WebP: { clean: webp([riff('VP8 ', bytes)]), planted: webp([riff('VP8 ', bytes), riff('XMP ', Buffer.from(word))]), says: /\(WebP XMP\)/ },
    'animated WebP': { clean: animatedWebp(bytes), planted: animatedWebp(bytes, riff('EXIF', exif(word))), says: /\(WebP EXIF\)/ },
    'animated PNG': { clean: apng(bytes), planted: apng(bytes, ['tEXt', Buffer.concat([Buffer.from('Comment'), nul, Buffer.from(word)])]), says: /\(PNG tEXt\)/ },
  };
  for (const [what, { clean }] of Object.entries(forms)) assert.ok(clean.length >= FIVE_MB, what);
  const passed = scanEach(Object.fromEntries(Object.entries(forms).map(([what, f]) => [what, f.clean])), withConfig());
  assert.equal(passed.code, 0, passed.out);
  const caught = scanEach(Object.fromEntries(Object.entries(forms).map(([what, f]) => [what, f.planted])), withConfig());
  assert.equal(caught.code, 1, caught.out);
  for (const [what, line] of caught.said) assert.match(line, forms[what].says, what);
  assert.doesNotMatch(caught.out, /zephyrine/i);
});

test('a private word exits 1 in every part of an image that holds words', () => {
  for (const said of ['made for zephyrine_app', PRIVATE_EMAIL]) {
    const r = scanEach({
      'a JPEG comment': jpeg([COM(said)]),
      "a JPEG's XMP": jpeg([jpegXmp(`<x:xmpmeta>${said}</x:xmpmeta>`)]),
      "a JPEG's Exif": jpeg([jpegExif(exif(said))]),
      "a JPEG's Exif in UTF-16": jpeg([jpegExif(tiff([[AUTHOR, 1, Buffer.from(said, 'utf16le')]]))]),
      "a JPEG's colour profile": jpeg([jpegIcc(icc(Buffer.from(said)))]),
      "a JPEG's IPTC, as macOS writes it": jpeg([jpegPhotoshop(iptc(said))]),
      "a JPEG's Photoshop text": jpeg([jpegPhotoshop(Buffer.from(said))]),
      'a JPEG table': jpeg([segment(0xdb, dqt(said))]),
      'a GIF comment': gif([gifComment(said)]),
      'a GIF comment across its blocks': gif([gifComment(said, 7)]),
      "a GIF's plain text": gif([gifPlainText(said)]),
      "a GIF application's data": gif([gifApplication(said)]),
      "a WebP's XMP": webp([riff('VP8 ', Buffer.from([1])), riff('XMP ', Buffer.from(said))]),
      "a WebP's Exif": webp([riff('VP8 ', Buffer.from([1])), riff('EXIF', exif(said))]),
      "a WebP's Exif, with Exif's own head": webp([riff('VP8 ', Buffer.from([1])), riff('EXIF', Buffer.concat([Buffer.from('Exif'), nul, nul, exif(said)]))]),
      "a WebP's colour profile": webp([riff('VP8 ', Buffer.from([1])), riff('ICCP', icc(Buffer.from(said)))]),
      "a colour profile's name": png([['iCCP', Buffer.concat([Buffer.from('Profile'), nul, nul, deflateSync(iccProfile([['desc', iccDesc(Buffer.from(said))]]))])]]),
      "a colour profile's name in UTF-16": jpeg([jpegIcc(iccProfile([['desc', iccMluc(utf16be(said))]]))]),
      "an Exif's user comment": png([['eXIf', tiff([[USER_COMMENT, 7, Buffer.concat([Buffer.from('ASCII'), nul, nul, nul, Buffer.from(said)])]])]]),
      'a tag in a second list': png([['eXIf', exifList(said)]]),
    }, withConfig());
    assert.equal(r.code, 1, r.out);
    for (const [what, line] of r.said) assert.match(line, /is (a term from the live config|a private email)/, `${what}: it read the word: ${r.out}`);
    assert.doesNotMatch(r.out, /zephyrine|privatecorp/i);
  }
  // the few bytes before a frame or a plain text are read too
  const heads = scanEach({
    "the head of a GIF's plain text": gif([gifExtension(0x01, Buffer.from([12]), Buffer.from('zephyrine'.padEnd(12)), subBlocks(Buffer.from('clean words')))]),
    "a WebP frame's head": webp([VP8X, ANIM, riff('ANMF', Buffer.from('zephyrine'.padEnd(16)))]),
  }, withConfig());
  for (const [what, line] of heads.said) assert.match(line, /is a term from the live config/, what);
  // and the same places saying nothing private pass, so it is the word that fails them
  const fine = 'made in Inkscape';
  const clean = scanEach({
    JPEG: jpeg([COM(fine), jpegXmp(fine), jpegExif(exif(fine)), jpegIcc(icc(Buffer.from(fine))), jpegPhotoshop(Buffer.alloc(0), noise(16), iptc(fine))]),
    GIF: gif([gifComment(fine), gifPlainText(fine), gifApplication(fine), gifExtension(0xff, Buffer.from([11]), Buffer.from('NETSCAPE2.0'), subBlocks(Buffer.from([1, 0, 0])))]),
    WebP: webp([VP8X, riff('ICCP', icc(Buffer.from(fine))), riff('VP8 ', Buffer.from([1])), riff('EXIF', exif(fine)), riff('XMP ', Buffer.from(fine))]),
    'animated WebP': animatedWebp(Buffer.from([1, 2, 3])),
    PNG: png([['eXIf', exifList(fine)], ['tEXt', Buffer.concat([Buffer.from('Title'), nul, Buffer.from(fine)])]]),
    GIF87a: Buffer.concat([Buffer.from('GIF87a'), gif().subarray(6)]),
  }, withConfig());
  assert.equal(clean.code, 0, clean.out);
});

test("what macOS itself writes passes, and the words it was told to write exit 1", { skip: existsSync('/usr/bin/sips') ? false : 'no sips here' }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'nova-leak-sips-'));
  writeFileSync(join(dir, 'a.png'), png([]));
  const sips = (...args: string[]) => spawnSync('/usr/bin/sips', args, { cwd: dir, stdio: 'ignore' }).status === 0;
  const names = { 'a.jpg': 'jpeg', 'a.gif': 'gif', 'b.png': 'png' };
  const read = (files: string[]) => Object.fromEntries(files.map(f => [f, readFileSync(join(dir, f))]));
  for (const [name, format] of Object.entries(names)) if (!sips('-s', 'format', format, 'a.png', '--out', name)) { t.skip("sips can't run here"); return; }
  const profiles = '/System/Library/ColorSync/Profiles';
  for (const [name, from, profile] of [['c.png', 'b.png', 'sRGB Profile.icc'], ['b.jpg', 'a.jpg', 'Display P3.icc']]) if (!sips('--embedProfile', join(profiles, profile), from, '--out', name)) { t.skip("sips can't run here"); return; }
  const clean = scanEach({ ...read([...Object.keys(names), 'c.png', 'b.jpg']), ...Object.fromEntries(['sRGB Profile.icc', 'Display P3.icc', 'AdobeRGB1998.icc', 'Generic RGB Profile.icc', 'Generic Gray Profile.icc', 'ITU-2020.icc'].map(f => [f, webp([riff('VP8 ', Buffer.from([1])), riff('ICCP', readFileSync(join(profiles, f)))])])) }, withConfig());
  assert.equal(clean.code, 0, clean.out);
  // a profile of lookup tables is one it can't vouch for
  assert.match(scan(tree({ 'a.webp': webp([riff('VP8 ', Buffer.from([1])), riff('ICCP', readFileSync(join(profiles, 'Generic CMYK Profile.icc')))]) }), withConfig()).out, /^a\.webp: can't be read \(its colour profile holds a tag this scan can't read\)/m);
  for (const name of ['a.jpg', 'b.png']) if (!sips('--setProperty', 'description', 'made for zephyrine_app', name)) { t.skip("sips can't run here"); return; }
  const planted = scanEach(read(['a.jpg', 'b.png']), withConfig());
  assert.equal(planted.code, 1, planted.out);
  for (const [name, line] of planted.said) assert.match(line, /is a term from the live config/, name);
  assert.doesNotMatch(planted.out, /zephyrine/i);
});

test("each image it can't parse to its end exits 1, as a file it can't read, whatever its first bytes say", () => {
  const packed = gzipSync(Buffer.from('nothing private')), words = Buffer.from('nothing private');
  const r = scanEach({
    'gzip behind a JPEG header': Buffer.concat([Buffer.from('ffd8ff', 'hex'), packed]),
    'gzip behind a GIF header': Buffer.concat([Buffer.from('GIF89a'), packed]),
    'gzip behind a WebP header': Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), packed]),
    'a JPEG with bytes after its end': jpeg([], undefined, packed),
    'a JPEG cut short in a segment': jpeg().subarray(0, 12),
    'a JPEG with no end': jpeg().subarray(0, jpeg().length - 2),
    'a JPEG with a segment size that lies': Buffer.concat([Buffer.from('ffd8ffe1ffff', 'hex'), words]),
    'a JPEG segment of size 0': Buffer.concat([Buffer.from('ffd8ffe10000', 'hex'), words]),
    'a JPEG with a stray byte between segments': Buffer.concat([jpeg().subarray(0, 20), Buffer.from([0x41]), jpeg().subarray(20)]),
    'a JPEG application segment it does not know': jpeg([segment(0xe5, words)]),
    'a JPEG segment it does not know': jpeg([segment(0x02, words)]),
    'a Photoshop segment with a thumbnail': jpeg([jpegPhotoshop(noise(64))]),
    'a Photoshop segment with another kind of block': jpeg([segment(0xed, Buffer.concat([Buffer.from('Photoshop 3.0'), nul, Buffer.from('nothing private')]))]),
    'a Photoshop block cut short': jpeg([segment(0xed, Buffer.concat([Buffer.from('Photoshop 3.0'), nul, Buffer.from('8BIM'), Buffer.from('04040000000000ff', 'hex')]))]),
    'IPTC records cut short': jpeg([jpegPhotoshop(iptc('nothing private at all').subarray(0, 20))]),
    'a JFIF mark with a thumbnail': Buffer.concat([Buffer.from('ffd8', 'hex'), segment(0xe0, Buffer.concat([Buffer.from('JFIF'), nul, Buffer.alloc(9), noise(30)])), jpeg().subarray(2)]),
    'a GIF with bytes after its end': gif([], undefined, packed),
    'a GIF with no end': gif().subarray(0, gif().length - 1),
    'a GIF cut short in a block': gif().subarray(0, gif().length - 3),
    'a GIF cut short in its colours': gif().subarray(0, 15),
    'a GIF block it does not know': Buffer.concat([gif().subarray(0, 19), Buffer.from([0x99]), gif().subarray(19)]),
    'a GIF extension it does not know': gif([gifExtension(0x77, subBlocks(words))]),
    'a graphic control extension too long': gif([gifExtension(0xf9, subBlocks(words))]),
    'a WebP with bytes after its end': webp(undefined, packed),
    'a WebP with a chunk it would read after its end': webp(undefined, riff('XMP ', Buffer.from('clean words'))),
    'a WebP whose size lies': (() => { const b = webp(); b.writeUInt32LE(b.length * 2, 4); return b; })(),
    'a WebP cut short in a chunk': (() => { const b = riff('VP8 ', Buffer.alloc(40)).subarray(0, 20), head = Buffer.alloc(8); head.write('RIFF', 'latin1'); head.writeUInt32LE(b.length + 4, 4); return Buffer.concat([head, Buffer.from('WEBP'), b]); })(),
    'a WebP chunk it does not know': webp([riff('VP8 ', Buffer.from([1])), riff('abCd', words)]),
    'a byte in the padding after a WebP chunk': (() => { const b = webp([riff('VP8 ', Buffer.from([1])), riff('VP8L', Buffer.from([2, 3]))]); b[b.length - 11] = 0x41; return b; })(),
    'a chunk named nearly as pixels are': webp([riff('VP8\t', words)]),
    'a WebP frame chunk it does not know': webp([VP8X, ANIM, riff('ANMF', Buffer.concat([Buffer.alloc(16), riff('abCd', words)]))]),
    'a VP8X too long': webp([riff('VP8X', Buffer.alloc(11))]),
    'an ANIM too long': webp([riff('ANIM', Buffer.alloc(7))]),
    'a PNG chunk too long for its kind': png([['tIME', words]]),
    'a PNG chunk with a wrong checksum': (() => { const b = png([['tEXt', Buffer.concat([Buffer.from('Title'), nul, words])]]); b[b.indexOf('tEXt') + 6] ^= 1; return b; })(),
    'a palette histogram, which holds any numbers': png([['hIST', packed]]),
    'a suggested palette, which holds any numbers': png([['sPLT', Buffer.concat([Buffer.from('Palette'), nul, packed])]]),
    'gzip as an iDOT': png([['iDOT', packed]]),
    'an iDOT cut into too many parts': png([['iDOT', Buffer.concat([u32(65), u32(0)])]]),
    'an iDOT with a reserved word': png([['iDOT', Buffer.concat([u32(2), u32(1)])]]),
    'an iDOT too short': png([['iDOT', u32(2)]]),
  }, novaHome());
  assert.equal(r.code, 1, r.out);
  for (const [what, line] of r.said) assert.match(line, /: can't be read/, what);
});

test('compressed data inside an image exits 1, whatever it holds, since a read would pass it unseen', () => {
  // no term is loaded and no private word is in it: only that it can't be read fails each of these
  const clear = Buffer.from('nothing private at all in these words');
  const forms = { gzip: gzipSync(clear), zlib: deflateSync(clear), 'raw deflate': deflateRawSync(clear), brotli: brotliCompressSync(clear) };
  for (const [kind, packed] of Object.entries(forms)) {
    const r = scanEach({
      "after a PNG's IEND": png([], packed),
      'in a PNG tEXt': png([['tEXt', Buffer.concat([Buffer.from('Comment'), nul, packed])]]),
      "as a PNG tEXt's name": png([['tEXt', Buffer.concat([packed, nul, Buffer.from('clean words')])]]),
      "as a PNG zTXt's name": png([['zTXt', Buffer.concat([packed, nul, nul, deflateSync(Buffer.from('clean words'))])]]),
      "as a PNG colour profile's name": png([['iCCP', Buffer.concat([packed, nul, nul, deflateSync(icc(Buffer.alloc(0)))])]]),
      "as a PNG iTXt's language": png([['iTXt', Buffer.concat([Buffer.from('Title'), nul, nul, nul, packed, nul, nul, Buffer.from('clean words')])]]),
      'in a PNG eXIf, behind its header': png([['eXIf', Buffer.concat([Buffer.from('4d4d002a00000008', 'hex'), packed])]]),
      'in a PNG eXIf, after its tags': png([['eXIf', tiff([[0x0112, 3, Buffer.from([0, 1])]], packed)]]),
      "in a PNG eXIf, as a tag's text": png([['eXIf', tiff([[DESCRIPTION, 2, packed]])]]),
      "in a PNG eXIf, as a tag's bytes": png([['eXIf', tiff([[USER_COMMENT, 7, packed]])]]),
      'in a PNG zTXt': png([['zTXt', Buffer.concat([Buffer.from('Comment'), nul, nul, deflateSync(packed)])]]),
      'in a PNG iTXt': png([['iTXt', Buffer.concat([Buffer.from('Title'), nul, nul, nul, Buffer.from('en'), nul, nul, packed])]]),
      'in a compressed PNG iTXt': png([['iTXt', Buffer.concat([Buffer.from('Title'), nul, Buffer.from([1, 0]), Buffer.from('en'), nul, nul, deflateSync(packed)])]]),
      'as a PNG colour profile': png([['iCCP', Buffer.concat([Buffer.from('Profile'), nul, nul, deflateSync(packed)])]]),
      'in a JPEG comment': jpeg([COM(packed)]),
      "in a JPEG's XMP": jpeg([jpegXmp(packed)]),
      "in a JPEG's Exif": jpeg([jpegExif(Buffer.concat([Buffer.from('4d4d002a00000008', 'hex'), packed]))]),
      "in a JPEG's Photoshop segment": jpeg([jpegPhotoshop(packed)]),
      "as a Photoshop block's name": jpeg([segment(0xed, Buffer.concat([Buffer.from('Photoshop 3.0'), nul, Buffer.from('8BIM'), Buffer.from([4, 4, packed.length]), packed, packed.length % 2 ? Buffer.alloc(0) : nul, Buffer.alloc(4)]))]),
      "in a JPEG's IPTC": jpeg([jpegPhotoshop(iptc(packed))]),
      'as a JPEG colour profile': jpeg([jpegIcc(packed)]),
      'in a GIF comment': gif([gifComment(packed)]),
      "in a GIF's plain text": gif([gifPlainText(packed)]),
      "in a GIF application's data": gif([gifApplication(packed)]),
      "in a WebP's XMP": webp([riff('VP8 ', Buffer.from([1])), riff('XMP ', packed)]),
      "in a WebP's Exif": webp([riff('VP8 ', Buffer.from([1])), riff('EXIF', packed)]),
      'as a WebP colour profile': webp([riff('VP8 ', Buffer.from([1])), riff('ICCP', packed)]),
    }, novaHome());
    assert.equal(r.code, 1, `${kind}: ${r.out}`);
    for (const [what, line] of r.said) assert.match(line, /: can't be read/, `${kind} ${what}`);
  }
  // a compressed chunk's name is read as text too, its stream good or not
  const named = (name: string, chunk: string, value: Buffer) => png([[chunk, Buffer.concat([Buffer.from(name, 'latin1'), nul, nul, deflateSync(value)])]]);
  const names = scanEach({ 'a zTXt': named('\x1f\x8b\x08 made by', 'zTXt', Buffer.from('clean words')), 'an iCCP': named('\x1f\x8b\x08 made by', 'iCCP', icc(Buffer.from('clean words'))) }, novaHome());
  for (const [what, line] of names.said) assert.match(line, /: can't be read \(its name isn't text it can read\)/, what);
  // a tag's bytes that are numbers stay numbers, up to a size that holds no file
  const exifs = (o: Record<string, Buffer>) => scanEach(Object.fromEntries(Object.entries(o).map(([what, b]) => [what, png([['eXIf', b]])])), novaHome());
  const few = exifs({ 'a few numbers': tiff([[0x9c9c, 1, Buffer.from([1, 2, 3, 4, 5, 6, 7, 8])], [0x013e, 5, Buffer.alloc(16, 7)]]), 'a list that names itself is read once': tiff([[0x8769, 4, Buffer.from([0, 0, 0, 8])]]) });
  assert.equal(few.code, 0, few.out);
  const not = exifs({
    'more numbers than a tag ever holds': tiff([[0x013e, 5, Buffer.alloc(72, 7)]]),
    'a type TIFF has not got': tiff([[0x013e, 99, Buffer.alloc(8)]]),
    'no TIFF header': Buffer.from('not a TIFF at all'),
    'an Exif cut short': tiff([[DESCRIPTION, 2, Buffer.from('clean words')]]).subarray(0, 30),
    'a pointer past its end': tiff([[0x8769, 4, Buffer.from([0, 0, 9, 9])]]),
  });
  assert.equal(not.code, 1, not.out);
  for (const [what, line] of not.said) assert.match(line, /: can't be read/, what);
});

test('bytes after a compressed stream exit 1, in each chunk that inflates one, whatever they hold', () => {
  const clean = Buffer.from('clean words');
  for (const [what, after] of Object.entries<Buffer>({ 'a private word': Buffer.from('made for zephyrine_app'), 'gzip data': gzipSync(Buffer.from('made for zephyrine_app')), 'clean words': clean })) {
    const r = scanEach({
      zTXt: png([['zTXt', Buffer.concat([Buffer.from('Comment'), nul, nul, deflateSync(clean), after])]]),
      iCCP: png([['iCCP', Buffer.concat([Buffer.from('Profile'), nul, nul, deflateSync(icc(clean)), after])]]),
      'compressed iTXt': png([['iTXt', Buffer.concat([Buffer.from('Title'), nul, Buffer.from([1, 0]), Buffer.from('en'), nul, nul, deflateSync(clean), after])]]),
    }, withConfig());
    assert.equal(r.code, 1, `${what}: ${r.out}`);
    for (const [chunk, line] of r.said) assert.match(line, /can't be read \(it holds bytes after a compressed stream\)/, `${what} after a ${chunk}'s stream`);
    assert.doesNotMatch(r.out, /zephyrine/i);
  }
  const big = Buffer.from('clean words '.repeat(500_000));
  assert.match(scan(tree({ 'a.png': png([['zTXt', Buffer.concat([Buffer.from('Comment'), nul, nul, deflateSync(big)])]]) }), novaHome()).out, /^a\.png: can't be read/m, 'more text than metadata holds');
});

test("a JPEG's tables are exactly as big as their counts say, with values of their kind, so compressed data doesn't fit in one", () => {
  const packed = gzipSync(Buffer.from('nothing private at all in these words')), frame = Buffer.from('080001000101011100', 'hex');
  const counted = (at: number, n: number) => { const counts = Buffer.alloc(16); counts[at] = n; return counts; };
  const bad = scanEach({
    'gzip as a quantisation table': jpeg([segment(0xdb, packed)]),
    'gzip in a table of the right size': jpeg([segment(0xdb, dqt(Buffer.concat([packed, Buffer.alloc(64 - packed.length, 1)])))]),
    'gzip as a Huffman table': jpeg([segment(0xc4, packed)]),
    "gzip as a Huffman table's symbols": jpeg([segment(0xc4, dht(packed))]),
    'gzip as a restart interval': jpeg([segment(0xdd, packed)]),
    'gzip behind a frame': jpeg([segment(0xc1, Buffer.concat([frame, packed]))]),
    'gzip inside a scan header': Buffer.concat([Buffer.from('ffd8', 'hex'), segment(0xdb, dqt()), segment(0xc0, frame), segment(0xda, Buffer.concat([Buffer.from('010100003f00', 'hex'), packed])), Buffer.from('ffd9', 'hex')]),
    'a table of 60 KB': jpeg([segment(0xdb, Buffer.alloc(60_000, 1))]),
    'a table with a byte too many': jpeg([segment(0xdb, Buffer.concat([dqt(), Buffer.from([1])]))]),
    'a table with a byte too few': jpeg([segment(0xdb, dqt().subarray(0, 64))]),
    'an empty quantisation table': jpeg([segment(0xdb, Buffer.alloc(0))]),
    'an empty Huffman table': jpeg([segment(0xc4, Buffer.alloc(0))]),
    'a table with a zero in it': jpeg([segment(0xdb, dqt(Buffer.concat([Buffer.alloc(63, 1), nul])))]),
    'a wide table with a zero in it': jpeg([segment(0xdb, dqt(Buffer.alloc(128, 0).fill(1, 0, 126), 0x10))]),
    'a precision that is none': jpeg([segment(0xdb, dqt(Buffer.alloc(192, 1), 0x20))]),
    'a table number past the last': jpeg([segment(0xdb, dqt(undefined, 0x04))]),
    'a Huffman class that is none': jpeg([segment(0xc4, dht(Buffer.from([1, 2]), 0x20))]),
    "a Huffman table's codes that can't fit": jpeg([segment(0xc4, Buffer.concat([nul, counted(0, 3), Buffer.from([1, 2, 3])]))]),
    'a Huffman table short of its symbols': jpeg([segment(0xc4, Buffer.concat([nul, counted(15, 9), Buffer.from([1, 2])]))]),
    'a frame of no parts': jpeg([segment(0xc1, Buffer.from('080001000100', 'hex'))]),
    'a frame of five parts': jpeg([segment(0xc1, Buffer.concat([Buffer.from('080001000105', 'hex'), Buffer.alloc(15, 1)]))]),
    'a restart interval of three bytes': jpeg([segment(0xdd, Buffer.from([0, 1, 2]))]),
    ...Object.fromEntries([0xc3, 0xc5, 0xc8, 0xc9, 0xcc, 0xdc, 0xde, 0xdf].map(marker => [`marker ${marker.toString(16)}`, jpeg([segment(marker, Buffer.from('0001', 'hex'))])])),
    'more tables than any JPEG has': jpeg(Array.from({ length: 300 }, () => segment(0xdb, dqt()))),
  }, novaHome());
  assert.equal(bad.code, 1, bad.out);
  for (const [what, line] of bad.said) assert.match(line, /: can't be read/, what);
  const scanOf = (data: Buffer) => [segment(0xda, Buffer.from('010100003f00', 'hex')), data];
  const good = scanEach({
    'a wide table': jpeg([segment(0xdb, dqt(Buffer.alloc(128, 1), 0x10))]),
    'two tables in one segment': jpeg([segment(0xdb, Buffer.concat([dqt(undefined, 0), dqt(undefined, 1)]))]),
    'two Huffman tables in one segment': jpeg([segment(0xc4, Buffer.concat([dht(Buffer.from([1, 2]), 0), dht(Buffer.from([3, 4]), 0x11)]))]),
    'a restart interval': jpeg([segment(0xdd, Buffer.from([0, 8]))]),
    'a progressive JPEG, its tables between its scans': Buffer.concat([Buffer.from('ffd8', 'hex'), segment(0xdb, dqt()), segment(0xc2, frame), segment(0xc4, dht(Buffer.from([1, 2]))), ...scanOf(Buffer.from([1, 2])), segment(0xc4, dht(Buffer.from([3, 4]), 0x10)), ...scanOf(Buffer.from([3, 4])), Buffer.from('ffd9', 'hex')]),
    'as many tables as a JPEG may have': jpeg(Array.from({ length: 200 }, () => segment(0xdb, dqt()))),
  }, novaHome());
  assert.equal(good.code, 0, good.out);
});

test("a colour profile is walked tag by tag in each image that can hold one, so compressed data has nowhere to go, and its words are read", () => {
  const packed = gzipSync(Buffer.from('nothing private at all in these words')), even = packed.subarray(packed.length % 2);
  const inImages = (name: string, profile: Buffer): Record<string, Buffer> => ({
    [`${name}, in a PNG`]: png([['iCCP', Buffer.concat([Buffer.from('Profile'), nul, nul, deflateSync(profile)])]]),
    [`${name}, in a JPEG`]: jpeg([jpegIcc(profile)]),
    [`${name}, in a WebP`]: webp([riff('VP8 ', Buffer.from([1])), riff('ICCP', profile)]),
  });
  const good = iccProfile([['desc', iccDesc(Buffer.from('A display'), utf16be('Ein Bildschirm'))], ['cprt', iccTag('text', Buffer.from('made in Inkscape'))], ['wtpt', iccTag('XYZ ', Buffer.alloc(12, 1))], ['rTRC', iccTag('curv', u32(3), Buffer.from('000080008000', 'hex').subarray(0, 6))], ['gTRC', iccTag('para', Buffer.alloc(4))], ['chad', iccTag('sf32', Buffer.alloc(36, 1))], ['dscm', iccMluc(utf16be('\u0634\u0627\u0634\u0629 \u753b\u9762 Screen'))]], Buffer.alloc(3));
  const clean = scanEach(inImages('every kind of tag', good), withConfig());
  assert.equal(clean.code, 0, clean.out);
  const tailed = Buffer.from(iccProfile([['cprt', iccTag('text', Buffer.from('clean words'))]], Buffer.from([0, 0, 9])));
  const wordInHeader = Buffer.from(icc(Buffer.from('clean words')));
  wordInHeader.write('zephyrine', 110, 'latin1');
  const bad = scanEach({
    ...inImages('gzip behind a good header', iccProfile([], packed)),
    ...inImages('gzip behind its tags', iccProfile([['cprt', iccTag('text', Buffer.from('clean words'))]], packed)),
    ...inImages('a byte no tag names', tailed),
    ...inImages('gzip in a type it does not know', iccProfile([['cprt', iccTag('zzzz', packed)]])),
    ...inImages('gzip as a lookup table', iccProfile([['A2B0', iccTag('mft2', packed)]])),
    ...inImages('gzip as words', iccProfile([['cprt', iccTag('text', packed)]])),
    ...inImages("gzip as a name's ASCII", iccProfile([['desc', iccDesc(packed)]])),
    ...inImages("gzip as a name's UTF-16", iccProfile([['desc', iccDesc(Buffer.from('A display'), even)]])),
    ...inImages('gzip as a name in UTF-16', iccProfile([['dscm', iccMluc(even)]])),
    ...inImages('gzip as a curve', iccProfile([['rTRC', iccTag('curv', u32(even.length / 2), even)]])),
    ...inImages('gzip as more numbers than a type has', iccProfile([['wtpt', iccTag('XYZ ', packed)]])),
    ...inImages("a name's record that is no record", iccProfile([['dscm', Buffer.concat([iccTag('mluc', u32(1), u32(12)), packed.subarray(0, 12), utf16be('Screen')])]])),
    ...inImages("a name's record past its tag", iccProfile([['dscm', Buffer.concat([iccTag('mluc', u32(1), u32(12), Buffer.from('enUS'), u32(9999), u32(28)), utf16be('Screen')])]])),
    ...inImages('a tag that starts past its end', Buffer.from(iccProfile([['cprt', iccTag('text', Buffer.from('clean words'))]])).fill(0xff, 136, 140)),
    ...inImages('a tag that runs past its end', Buffer.from(iccProfile([['cprt', iccTag('text', Buffer.from('clean words'))]])).fill(0x7f, 140, 144)),
    ...inImages('more tags than a profile has', Buffer.from(iccProfile(Array.from({ length: 65 }, () => ['cprt', iccTag('text', Buffer.from('a'))] as [string, Buffer])))),
    ...inImages('a curve past its end', iccProfile([['rTRC', iccTag('curv', u32(99), Buffer.from('0001', 'hex'))]])),
    ...inImages('a word in the header', wordInHeader),
  }, novaHome());
  assert.equal(bad.code, 1, bad.out);
  for (const [what, line] of bad.said) assert.match(line, /: can't be read/, what);
});

test('words written as hex or base64 in metadata exit 1, whatever they hold, as a read would pass them unseen', () => {
  const hidden = Buffer.from('made for zephyrine_app, and much more of it than a line can hold in one run');
  for (const [form, run] of Object.entries({ hex: hidden.toString('hex'), base64: hidden.toString('base64'), 'hex over lines': `\nexif\n  ${hidden.length}\n${hidden.toString('hex')}\n` })) {
    const r = scanEach({
      'a PNG tEXt, as ImageMagick writes one': png([['tEXt', Buffer.concat([Buffer.from('Raw profile type exif'), nul, Buffer.from(run)])]]),
      'a compressed PNG zTXt': png([['zTXt', Buffer.concat([Buffer.from('Raw profile type exif'), nul, nul, deflateSync(Buffer.from(run))])]]),
      "a JPEG's XMP": jpeg([jpegXmp(`<x>${run}</x>`)]),
      'a GIF comment': gif([gifComment(run)]),
      "a WebP's XMP": webp([riff('VP8 ', Buffer.from([1])), riff('XMP ', Buffer.from(run))]),
      "an Exif's words": png([['eXIf', exif(run)]]),
      "a colour profile's words": webp([riff('VP8 ', Buffer.from([1])), riff('ICCP', icc(Buffer.from(run)))]),
    }, withConfig());
    assert.equal(r.code, 1, `${form}: ${r.out}`);
    for (const [what, line] of r.said) assert.match(line, /: can't be read/, `${form} in ${what}`);
  }
  // a long word that isn't one run, as a URL or an identifier in XMP, is words
  const words = `<rdf:Description rdf:about="uuid:faf5bdd5-ba3d-11da-ad31-d33d75182f1b" xmlns:xmp="http://ns.adobe.com/xap/1.0/">${'a long line of plain words '.repeat(8)}</rdf:Description>`;
  const fine = scanEach({ "a JPEG's XMP": jpeg([jpegXmp(words)]), 'a WebP': webp([riff('VP8 ', Buffer.from([1])), riff('XMP ', Buffer.from(words))]) }, withConfig());
  assert.equal(fine.code, 0, fine.out);
});

test("anything after a PNG's IEND exits 1, clean or not, as bytes it can't vouch for", () => {
  for (const after of [Buffer.from('nothing private'), gzipSync(Buffer.from('nothing private')), nul]) {
    const r = scan(tree({ 'a.png': png([], after) }), novaHome());
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /^a\.png: can't be read \(it holds bytes after its end\)/m);
  }
  assert.equal(scan(tree({ 'a.png': png([]) }), novaHome()).code, 0, 'and with nothing there it passes');
});

test('a base64 data URI in any text exits 1, in Markdown and in an SVG, clean or not, and says where', () => {
  const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64'), BASE = 'base' + '64';
  const planted = b64('made for zephyrine_app');
  for (const [name, text] of Object.entries({
    'a.md': `# Title\n\n![shot](data:image/png;${BASE},${planted})\n`,
    'a.svg': `<svg xmlns="http://www.w3.org/2000/svg">\n<image href="data:image/png;${BASE},${b64(pngChunks('made for zephyrine_app').tEXt)}"/>\n</svg>\n`,
    'b.md': `![clean](data:text/plain;${BASE},${b64('nothing private')})\n`,
    'b.svg': `<svg><image href="DATA:IMAGE/PNG;${BASE.toUpperCase()},AAAA"/></svg>\n`,
    'c.md': `[x](data:text/plain;charset=utf-8;${BASE},AAAA)\n`,
    'd.md': `[x](data:;${BASE},AAAA)\n`,
    'e.md': `[x](data:image/png; ${BASE},AAAA)\n`,
    'f.md': `[x](data:image/png\n;${BASE},AAAA)\n`,
    'a.html': `<img src='data:image/png;${BASE}, AAAA'>\n`,
    'a.css': `a { background: url(data:image/png;${BASE},AAAA); }\n`,
  })) {
    const r = scan(tree({ [name]: text }), withConfig());
    assert.equal(r.code, 1, `${name}: ${r.out}`);
    assert.match(r.out, new RegExp(`^${name.replace('.', '\\.')}: can't be read \\(it holds a base64 data URI at line \\d+`, 'm'), name);
    assert.doesNotMatch(r.out, /zephyrine|emVwaHly/i, name);
  }
  // in an image's text too
  assert.equal(scan(tree({ 'a.png': png([['tEXt', Buffer.concat([Buffer.from('Comment'), nul, Buffer.from(`data:text/plain;${BASE},AAAA`)])]]) }), novaHome()).code, 1, "in a PNG's tEXt");
  assert.equal(scan(tree({ 'a.jpg': jpeg([jpegXmp(`<x>data:text/plain;${BASE},AAAA</x>`)]) }), novaHome()).code, 1, "in a JPEG's XMP");
  // no data URI: words about one, a plain one, and one with its comma before the word
  for (const line of ['decode the base64, then read it', 'data:text/plain,hello', `data:text/plain,${BASE},AAAA`, `it says ;${BASE}, here`]) assert.equal(scan(tree({ 'a.md': `${line}\n` }), novaHome()).code, 0, line);
});

test("a term with a short word at an end is found where an identifier's words start and end, and never inside a longer word", () => {
  /** The lines of one file this term is found on, by one scan. */
  const hits = (term: string, lines: string[]) => {
    const r = scan(tree({ 'a.txt': `${lines.join('\n')}\n` }), novaHome({ terms: `${term}\n` }));
    return lines.filter((_, i) => new RegExp(`^a\\.txt:${i + 1}: `, 'm').test(r.out));
  };
  for (const [term, found, not] of [
    ['BlueOx', ['BlueOx', 'BlueOxApp', 'blueOxClient', 'blueoxService', 'myBlueOx', 'BlueOxes', 'BlueOx2', 'blueox', 'blueoxes', 'blueox2', 'BLUEOX', 'BLUEOXES', 'blue ox', 'blue-ox', 'BLUE_OX', 'the blue_ox_app', 'BlueOx.', "BlueOx's", 'BlueOXApp'], ['blue oxygen', 'blue-oxen', 'BlueOxygen', 'blueoxen']],
    ['Blue Ox', ['Blue Ox', 'BlueOxApp', 'blueOxClient', 'BlueOxes', 'BlueOx2', 'blue_ox'], ['blue oxygen', 'BlueOxygen']],
    ['TealFox', ['TealFox', 'TealFoxApp', 'tealFoxClient', 'tealfoxService', 'TealFoxes', 'TealFox2', 'teal-fox'], ['teal foxed', 'tealfoxed']],
    // a term in lower case is one word, and its plural in an identifier's capitals is still it: two words that touch aren't
    ['blueox', ['BlueOx', 'BlueOxes', 'blueOxes', 'myBlueOxApp'], ['BlueOxen', 'trueblueOxen']],
    ['Go Client', ['Go Client', 'myGoClient', 'GoClient', 'goClient', 'go_client', 'go-client', 'my_go_client', '2GoClient', 'XMLGoClient', 'GoClients'], ['cargoClient', 'CargoClient', 'ago client', 'mangoclient', 'LOGOCLIENT']],
    ['Work A', ['Work A', 'work a', 'work-a', 'WORK_A', 'WorkA', 'workA', 'myWorkA', 'WorkAClient', 'workAClient'], ['workaround', 'WorkAround', 'WORKAROUND', 'work and', 'Work Area', 'WORKABLE', 'workable', 'work as']],
    ['Fernlight A', ['Fernlight A', 'fernlight-a', 'FERNLIGHT_A', 'fernlight a', 'FernlightA'], ['fernlight and', 'fernlightalso']],
    ['InCo', ['InCo', 'myInCoThing', 'in-co', 'InCoApp'], ['isInCode', 'inCode', 'income', 'INCOME', 'sendingCode']],
  ] as [string, string[], string[]][]) {
    assert.deepEqual(hits(term, found), found, `${term}: each of these is the name`);
    assert.deepEqual(hits(term, not), [], `${term}: none of these is`);
  }
});

test("a URL's login counts as not private only with a :password", () => {
  const at = (...p: string[]) => p.join('@');
  for (const line of [`https://${at('name', 'host.com')}`, `https://${at('jane.doe', 'privatecorp.com')}/repo.git`, `ssh://${at('jane', 'host.com')}/x`, `postgres://${at('jane', 'db.host.io')}/app`, `git+https://${at('jane', 'host.com')}/x`, `see https://${at('jane', 'host.com')} here`]) {
    const r = scan(tree({ 'a.txt': `${line}\n` }), novaHome());
    assert.equal(r.code, 1, `${line}: a name in front of a host, with no password, is an address: ${r.out}`);
    assert.match(r.out, /a private email/, line);
  }
  for (const line of [`https://user:${at('secret', 'host.com')}`, `https://user:${at('secret', 'host.io')}/x`, `postgres://app:${at('hunter', 'db.host.io')}/app`, `https://:${at('token', 'host.com')}/x`, `https://user:pa$$${at('w0rd', 'host.com')}/x`, `redis://a:b:${at('c', 'host.com')}`]) {
    const r = scan(tree({ 'a.txt': `${line}\n` }), novaHome());
    assert.equal(r.code, 0, `${line}: a login with a password is no address: ${r.out}`);
  }
  // a colon elsewhere in the URL is no password, and what stands after the host's slash is the path
  for (const line of [`https://host.com:8080/${at('jane', 'host.com')}`, `https://host.com/a:b/${at('jane', 'host.com')}`, `https://host.com?a:${at('b', 'host.com')}`, `https://host.com#a:${at('b', 'host.com')}`]) assert.equal(scan(tree({ 'a.txt': `${line}\n` }), novaHome()).code, 1, line);
  // nor is a port with an address after what ends a URL: a login holds none of these, so a colon before them is no password
  const address = at('jane', 'host.com');
  for (const line of [
    `[https://host.com](mailto:${address})`, `https://host.com:8080,${address}`, `(https://host.com:8080)${address}`, `https://host.com:8080)${address}`, `[https://host.com:8080]${address}`,
    `https://host.com:8080;${address}`, `https://host.com:8080|${address}`, `| https://host.com:8080|${address} |`, `{https://host.com:8080}${address}`, `https://host.com:8080\\${address}`, `https://host.com:8080^${address}`,
    `https://host.com:8080&to=${address}`, `https://host.com:8080=${address}`, `'https://host.com:8080'${address}`, `https://host.com:8080，${address}`, `https://host.com:8080—${address}`,
  ]) {
    const r = scan(tree({ 'a.txt': `${line}\n` }), novaHome());
    assert.equal(r.code, 1, `${line}: a real address, read and called clean: ${r.out}`);
    assert.match(r.out, /a private email/, line);
  }
});

// ---------- with no terms, and when terms must be there ----------

test('with no live config and no terms file it runs its general patterns and says so, and the real tree is clean', { skip: existsSync(join(ROOT, '.git')) ? false : 'not a git checkout' }, () => {
  const r = scan(ROOT, novaHome());
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /clean in \d+ files, general patterns only: no live config and no public-terms\.txt/);
  assert.doesNotMatch(r.out, /no longer under/, 'no allowed fake key is stale');
  assert.equal(scan(tree({ 'a.txt': 'zephyrine_app\n' }), novaHome()).code, 0, 'with no terms a project name is nothing to it');
  assert.equal(scan(tree({ 'a.txt': GITHUB_TOKEN }), novaHome()).code, 1, 'but a shape still fails');
});

test('--require-terms exits 1 unless it read the live config and the terms file, with a term from each', () => {
  const clean = tree({ 'a.txt': 'fine\n' });
  const good = { config: CONFIG, terms: 'quillfeather\n' };
  const passed = scan(clean, novaHome(good), '--require-terms');
  assert.equal(passed.code, 0, passed.out);
  assert.match(passed.out, /clean in 1 file, general patterns and \d+ terms: \d+ from the live config, 1 from public-terms\.txt/);
  assert.equal(scan(clean, novaHome(), '--require-terms').code, 1, 'neither');
  assert.equal(scan(clean, novaHome({ config: CONFIG }), '--require-terms').code, 1, 'no terms file');
  assert.equal(scan(clean, novaHome({ terms: 'quillfeather\n' }), '--require-terms').code, 1, 'no live config');
  assert.equal(scan(clean, novaHome({ config: CONFIG, terms: '# only a comment\n\n' }), '--require-terms').code, 1, 'a terms file with no term');
  const words = allowList({ ordinary: { reason: 'everyday', words: ['nova', 'personal'] } });
  assert.equal(scan(tree({ 'a.txt': 'fine\n', 'public-allow.json': words }), novaHome({ config: { accounts: { personal: { label: 'Personal' } }, projects: { nova: { label: 'Nova' } }, timeZone: 'UTC' }, terms: 'quillfeather\n' }), '--require-terms').code, 1, 'a config whose values are all everyday words gives no term');
  // the plain command gives no such promise: where a critic's or a contributor's Nova home is empty, it passes
  assert.equal(scan(clean, novaHome()).code, 0);
  // and a hit still fails it
  assert.equal(scan(tree({ 'a.txt': 'quillfeather\n' }), novaHome(good), '--require-terms').code, 1);
});

test('an option it does not know exits 1: a typo must not pass as a scan with no terms', () => {
  assert.equal(scan(tree({ 'a.txt': 'fine\n' }), novaHome(), '--require-term').code, 1);
});

test("what it can't load fails the scan, and nothing it read goes out in an error", { skip: asRoot ? 'root reads everything' : false }, () => {
  const clean = tree({ 'a.txt': 'fine\n' });
  const broken = scan(clean, novaHome({ config: '{"projects":{"zephyrine_app"' }));
  assert.equal(broken.code, 1, 'a config it can\'t parse');
  assert.doesNotMatch(broken.out, /zephyrine/i, 'JSON errors quote the file; this one doesn\'t');
  assert.equal(scan(clean, novaHome({ config: '[1,2]' })).code, 1, 'a config that is no object');
  const lockedConfig = novaHome({ config: CONFIG });
  chmodSync(join(lockedConfig, 'nova.config.json'), 0o000);
  assert.equal(scan(clean, lockedConfig).code, 1, 'a config it may not read');
  const lockedTerms = novaHome({ terms: 'quillfeather\n' });
  chmodSync(join(lockedTerms, 'public-terms.txt'), 0o000);
  assert.equal(scan(clean, lockedTerms).code, 1, 'a terms file it may not read');
  const folderTerms = novaHome();
  mkdirSync(join(folderTerms, 'public-terms.txt'));
  assert.equal(scan(clean, folderTerms).code, 1, 'a terms "file" that is a folder');
  assert.equal(scan(tree({ 'a.txt': 'fine\n', 'public-allow.json': '{not json' }), novaHome()).code, 1, 'an allow-list it can\'t parse');
  assert.equal(scan(tree({ 'a.txt': 'fine\n', 'public-allow.json': allowList({ entries: [{ value: 'x-y' }] }) }), novaHome()).code, 1, 'an entry with no reason');
  assert.equal(scan(tree({ 'a.txt': 'fine\n', 'public-allow.json': allowList({ entries: [{ value: '', reason: 'r' }] }) }), novaHome()).code, 1, 'an entry with no value');
  assert.equal(scan(tree({ 'a.txt': 'fine\n', 'public-allow.json': allowList({ ordinary: { words: ['nova'] } }) }), novaHome()).code, 1, 'ordinary words with no reason');
  assert.equal(scan(tree({ 'a.txt': 'fine\n', 'public-allow.json': allowList({ fakeKeys: { reason: 'r', sha256: ['not a hash'] } }) }), novaHome()).code, 1, 'a fake key that is no hash');
  // git isn't to find a checkout above it, wherever the temp folder is
  const noRepo = realpathSync(mkdtempSync(join(tmpdir(), 'nova-leak-none-')));
  assert.equal(run(noRepo, { ...process.env, NOVA_HOME: novaHome(), GIT_CEILING_DIRECTORIES: dirname(noRepo) }, []).code, 1, 'no git checkout: it can\'t tell what is tracked');
  assert.match(scan(tree({}), novaHome()).out, /no tracked file to read/, 'nothing tracked');
  assert.equal(scan(tree({}), novaHome()).code, 1, 'a scan of nothing proves nothing');
});

test('it reads the whole checkout from any folder of it, never just the folder it was started in', () => {
  const t = tree({ 'sub/fine.txt': 'fine\n', 'zephyrine.txt': 'fine\n' });
  assert.equal(scan(join(t, 'sub'), withConfig()).code, 1);
});

test('a link is read as where it goes, and what it leads to is not followed', () => {
  const t = tree({ 'a.txt': 'fine\n' });
  symlinkSync('../zephyrine/notes', join(t, 'link'));
  execSync('git add -A -f', { cwd: t, stdio: 'pipe' });
  assert.equal(scan(t, withConfig()).code, 1, 'a private word in its target');
  const outside = join(novaHome(), 'key.txt');
  writeFileSync(outside, GITHUB_TOKEN);
  const u = tree({ 'a.txt': 'fine\n' });
  symlinkSync(outside, join(u, 'link'));
  execSync('git add -A -f', { cwd: u, stdio: 'pipe' });
  assert.equal(scan(u, novaHome()).code, 0, 'a tracked link holds a path, not the file it points at');
});

test("before the first switch, a checkout's own untracked config counts as the live config; NOVA_CONFIG goes first", () => {
  const t = tree({ 'a.txt': 'zephyrine_app\n' });
  writeFileSync(join(t, 'nova.config.json'), JSON.stringify(CONFIG));
  const env: NodeJS.ProcessEnv = { ...process.env, NOVA_HOME: novaHome() };
  delete env.NOVA_CONFIG;
  assert.equal(run(t, env, []).code, 1);
  assert.equal(run(t, { ...env, NOVA_CONFIG: join(novaHome(), 'nowhere.json') }, []).code, 0);
  const live = novaHome({ config: { projects: { other: {} }, timeZone: 'UTC' } });
  assert.equal(run(t, { ...env, NOVA_HOME: live }, []).code, 0, "Nova's own folder goes before the checkout's");
});

// ---------- public-exclude.txt ----------

test('public-exclude.txt takes out exact paths only, and never the scan, its test or its lists', () => {
  const body = { 'docs/private.md': 'about zephyrine_app\n', 'a.txt': 'fine\n' };
  assert.equal(scan(tree({ ...body, 'public-exclude.txt': '# what stays private\ndocs/private.md\n' }), withConfig()).code, 0, 'an excluded file is not read');
  for (const line of ['*.md', 'docs/', 'docs/*', 'docs/private', '**']) assert.equal(scan(tree({ ...body, 'public-exclude.txt': `${line}\n` }), withConfig()).code, 1, `${line} excludes nothing`);
  for (const f of ['tools/leak-scan.mjs', 'test/leak-scan.test.ts', 'public-allow.json', 'public-exclude.txt']) {
    const r = scan(tree({ 'a.txt': 'fine\n', 'public-exclude.txt': `${f}\n` }), novaHome());
    assert.equal(r.code, 1, `${f} can't be listed: ${r.out}`);
  }
});

test('the scan reads its own source, its test and the allow-list', () => {
  for (const f of ['tools/leak-scan.mjs', 'test/leak-scan.test.ts', 'public-exclude.txt']) assert.equal(scan(tree({ [f]: '# zephyrine_app\n' }), withConfig()).code, 1, f);
  const list = allowList({ entries: [{ value: 'x-y', reason: 'because of zephyrine_app' }] });
  assert.equal(scan(tree({ 'public-allow.json': list }), withConfig()).code, 1, 'a private word in a reason');
  // it holds no key shape to be exempted from: a key's value in it is a hit like any other
  assert.equal(scan(tree({ 'public-allow.json': allowList({ entries: [{ value: 'x-y', reason: `was ${GITHUB_TOKEN}` }], fakeKeys: { reason: 'r', sha256: [sha256(GITHUB_TOKEN)] } }) }), novaHome()).code, 1);
});

// ---------- the allow-list: exact values, near misses fail ----------

test('an allowed value covers that whole token only: a longer name, another host, a longer key or a fake key outside test/ exits 1', () => {
  const list = allowList({
    entries: [{ value: ['', 'Users', 'z'].join('/'), reason: 'invented' }, { value: ['mac', 'tail1234', 'ts', 'net'].join('.'), reason: 'invented' }],
    fakeKeys: { reason: 'made up', sha256: [sha256(GITHUB_TOKEN)] },
  });
  const ok = (body: Record<string, string>) => scan(tree({ 'public-allow.json': list, ...body }), novaHome());
  assert.equal(ok({ 'a.txt': `home ${['', 'Users', 'z', 'code'].join('/')}\nhost ${['mac', 'tail1234', 'ts', 'net'].join('.')}:4748\n`, 'test/x.test.ts': `'${GITHUB_TOKEN}'\n` }).code, 0, 'the exact values pass');
  for (const [name, body] of Object.entries<Record<string, string>>({
    'a longer home folder': { 'a.txt': ['', 'Users', 'zeta'].join('/') },
    'a home folder with a dot': { 'a.txt': ['', 'Users', 'z.eta'].join('/') },
    'a home folder with a dash': { 'a.txt': ['', 'Users', 'z-eta'].join('/') },
    'another tailnet host': { 'a.txt': ['mac2', 'tail1234', 'ts', 'net'].join('.') },
    'a host under the allowed one': { 'a.txt': ['x', 'mac', 'tail1234', 'ts', 'net'].join('.') },
    'a fake key with one more character': { 'test/x.test.ts': `${GITHUB_TOKEN}Z` },
    'a fake key with one less character': { 'test/x.test.ts': GITHUB_TOKEN.slice(0, -1) },
    'an allowed fake key outside test/': { 'src/x.ts': GITHUB_TOKEN },
    'an allowed fake key in a folder that only starts like test/': { 'tests/x.ts': GITHUB_TOKEN },
  })) {
    const r = ok(body);
    assert.equal(r.code, 1, `${name}: ${r.out}`);
  }
});

test('an entry with a file holds in that file only, and an entry is never a pattern', () => {
  const holder = allowList({ entries: [{ value: 'Zephyrine Ltd', file: 'LICENSE', reason: 'the holder' }] });
  const terms = () => novaHome({ terms: 'Zephyrine\n' });
  assert.equal(scan(tree({ 'public-allow.json': holder, LICENSE: 'Copyright Zephyrine Ltd\n' }), terms()).code, 0);
  const elsewhere = scan(tree({ 'public-allow.json': holder, 'README.md': 'Copyright Zephyrine Ltd\n' }), terms());
  assert.equal(elsewhere.code, 1, 'the same words in another file');
  assert.match(elsewhere.out, /^README\.md:1: /m);
  assert.doesNotMatch(elsewhere.out, /public-allow\.json/, 'the list may name it');
  const patterns = allowList({ entries: [{ value: '.*', reason: 'not a pattern' }, { value: 'zephyrine*', reason: 'not a pattern' }] });
  assert.equal(scan(tree({ 'public-allow.json': patterns, 'a.txt': 'zephyrine\n' }), terms()).code, 1, 'neither is a pattern: each matches only its own characters');
});

test('the allowed stored word covers only that lower-case word', () => {
  const home = () => novaHome({ terms: `${OWN_NAME}\n` });
  const list = allowList({ entries: REAL_ALLOW.entries.filter((e: { value: string }) => e.value === OWN_WORD) });
  const ok = (line: string) => scan(tree({ 'public-allow.json': list, 'src/a.ts': `${line}\n` }), home());
  for (const line of [`who: '${OWN_WORD}'`, `.m.${OWN_WORD}:hover`, `kind: 'from-${OWN_WORD}'`]) assert.equal(ok(line).code, 0, line);
  for (const line of [`said ${OWN_NAME}`, `said ${OWN_WORD.toUpperCase()}`, `said ${OWN_WORD}x`, `said x${OWN_WORD}`, `said ${OWN_WORD}_x`, `said ${OWN_WORD}-x`]) assert.equal(ok(line).code, 1, line);
});

test('an everyday word is no term only when a config value is that whole word; a term file\'s line is never skipped', () => {
  const list = JSON.stringify({ ordinary: { reason: 'everyday words, and the program\'s own name', words: ['nova', 'plain', 'work', 'personal'] } });
  const config = { accounts: { personal: { label: 'Personal' } }, contexts: { work: { label: CONTEXT_LABEL } }, projects: { nova: { label: 'Nova', repo: 'someone/nova', context: 'work' } }, timeZone: 'UTC' };
  const scanOf = (text: string, cfg: unknown = config) => scan(tree({ 'public-allow.json': list, 'a.txt': `${text}\n` }), novaHome({ config: cfg }));
  assert.equal(scanOf('Nova keeps the work in a personal folder').code, 0, 'plain English, and the program\'s own name');
  assert.equal(scanOf('Plain work is here. plain work. Personal, Work, Nova').code, 0, 'the same words in another case');
  assert.equal(scanOf(`He works on ${CONTEXT_LABEL} now`).code, 1, 'the name as written');
  assert.equal(scanOf(`repo: ${CONTEXT_LABEL.replace(' ', '')}Org`).code, 1, 'joined up as an identifier');
  assert.equal(scanOf(`const a = '${CONTEXT_LABEL.replace(' ', '-').toLowerCase()}';`).code, 1, 'and in lower case with a dash');
  assert.equal(scanOf(`# ${CONTEXT_LABEL.toUpperCase()}`).code, 1, 'and in capitals');
  assert.equal(scanOf(`a link to ${CONTEXT_LABEL.replace(' ', '%20')}`).code, 1, 'and in a link');
  assert.equal(scanOf('See personal notes today', { projects: { x: { label: 'Personal Notes' } }, timeZone: 'UTC' }).code, 1, 'more than the whole word: a term like any other');
  const onPurpose = scan(tree({ 'public-allow.json': list, 'a.txt': 'personal\n' }), novaHome({ terms: 'personal\n' }));
  assert.equal(onPurpose.code, 1, 'a term file says it on purpose');
  assert.match(onPurpose.out, /^a\.txt:1: /m);
});

test('a team key alone is no term, its ticket keys are; a word is found inside a longer one but not across two words of an identifier', () => {
  assert.equal(scan(tree({ 'a.txt': 'ZZQ is a word here, and so is ZZQ-x\n' }), withConfig()).code, 0);
  assert.equal(scan(tree({ 'a.txt': 'fixes ZZQ-12\n' }), withConfig()).code, 1);
  assert.equal(scan(tree({ 'a.txt': 'on branch feat/zzq-12-fix\n' }), withConfig()).code, 1, 'a branch writes it in lower case');
  assert.equal(scan(tree({ 'a.txt': 'fixes QQZ-7\n' }), novaHome({ terms: 'key:QQZ\n' })).code, 1, 'from the terms file');
  assert.equal(scan(tree({ 'a.txt': 'QQZ\n' }), novaHome({ terms: 'key:QQZ\n' })).code, 0);
  const term = () => novaHome({ terms: 'ngco\n' });
  assert.equal(scan(tree({ 'a.txt': 'sendingCode()\n' }), term()).code, 0, 'the end of one word and the start of the next');
  for (const said of ['ngco', 'NGCO', 'myNgcoThing', 'xngcox', 'the_ngco_app', 'NgCo', 'myNgCoThing', 'ngCo']) assert.equal(scan(tree({ 'a.txt': `${said}\n` }), term()).code, 1, said);
  const label = () => novaHome({ terms: 'Fernlight A\n' });
  assert.equal(scan(tree({ 'a.txt': 'fernlight and fernlightalso\n' }), label()).code, 0, 'a short last word counts only whole');
  for (const said of ['Fernlight A', 'fernlight-a', 'FERNLIGHT_A', 'fernlight a']) assert.equal(scan(tree({ 'a.txt': `see ${said} here\n` }), label()).code, 1, said);
  const short = () => novaHome({ terms: 'abc\n' });
  assert.equal(scan(tree({ 'a.txt': 'cabcab\n' }), short()).code, 0, 'a word under four letters counts only whole');
  assert.equal(scan(tree({ 'a.txt': 'an ABC here\n' }), short()).code, 1);
  for (const said of ['myAbcThing', 'AbcClient', 'clientAbc', 'the_abc_app']) assert.equal(scan(tree({ 'a.txt': `${said}\n` }), short()).code, 1, `${said}: a word of an identifier is whole`);
  for (const said of ['ABCD', 'Abcd', 'xabcx']) assert.equal(scan(tree({ 'a.txt': `${said}\n` }), short()).code, 0, `${said}: inside a longer word`);
});

// ---------- the real lists ----------

test('the real allow-list: a reason on everything, exact values, the login only where design point 2 keeps it, and five everyday words', () => {
  assert.deepEqual(REAL_ALLOW.ordinary.words, ['nova', 'code', 'personal', 'the', 'work']);
  assert.ok(REAL_ALLOW.ordinary.reason && REAL_ALLOW.fakeKeys.reason);
  const home = REAL_ALLOW.entries.find((e: { file?: string }) => e.file === 'src/releases.ts').value, login = home.split('/')[0].toLowerCase();
  for (const e of REAL_ALLOW.entries) {
    assert.ok(e.reason?.trim(), e.value);
    assert.deepEqual(Object.keys(e).filter(k => !['value', 'file', 'reason'].includes(k)), [], 'an entry says a value, maybe its file, and why');
    if (e.file) assert.ok(!e.file.endsWith('/'), 'a file, never a folder');
    if (e.value.toLowerCase().includes(login)) assert.ok(e.value === home || ['mac/Info.plist.in'].includes(e.file), e.file);
    if (e.value.includes(OWN_NAME)) assert.ok(e.value === home || ['package.json', 'README.md', 'mac/Info.plist.in', 'LICENSE'].includes(e.file), e.file);
  }
  assert.ok(REAL_ALLOW.fakeKeys.sha256.every((h: string) => /^[0-9a-f]{64}$/.test(h)));
  assert.deepEqual(Object.keys(REAL_ALLOW).sort(), ['about', 'entries', 'fakeKeys', 'ordinary']);
});

test("this repository's own name stands in any file, whole, and a longer name stays a hit", () => {
  const home = REAL_ALLOW.entries.find((e: { file?: string }) => e.file === 'src/releases.ts').value, [login, name] = home.split('/'), old = `${home}-archive`;
  const real = { 'public-allow.json': readFileSync(join(ROOT, 'public-allow.json')) };
  // the live config's repo as a private one beside this, and as this one
  for (const repo of [old, home]) {
    const nova = () => novaHome({ config: { projects: { nova: { repo } }, timeZone: 'Pacific/Rarotonga' } });
    for (const said of [`git clone git@github.com:${home}.git`, `https://github.com/${home}/pull/1`, `if: github.repository == '${home}'`, `cd ${name}`, `${name}/README.md`]) {
      const r = scan(tree({ ...real, 'notes.md': `${said}\n` }), nova());
      assert.equal(r.code, 0, `${repo}: ${said}: ${r.out}`);
    }
    for (const said of [old, `https://github.com/${old}.git`, `${old}/issues/1`, login, `${home}-fork`, `${home}2`, `${login}/${name}x`]) assert.equal(scan(tree({ ...real, 'notes.md': `${said}\n` }), nova()).code, 1, `${repo}: ${said}`);
  }
  // what the two words mean in code is no spelling of its name: the live config's repo makes no term of what may stand anywhere
  const after = () => novaHome({ config: { projects: { nova: { repo: home } }, timeZone: 'Pacific/Rarotonga' } });
  for (const said of ['[NOVA, HARNESS, OWNER]', "kind: 'nova' | 'harness'", 'Nova harness']) assert.equal(scan(tree({ ...real, 'notes.md': `${said}\n` }), after()).code, 0, said);
  // only a value the list lets stand anywhere: one it holds for one file is still a term everywhere else, and a terms file's lines are never skipped
  assert.equal(scan(tree({ 'public-allow.json': allowList({ entries: [{ value: 'Nova Harness', file: 'a.txt', reason: 'one file' }] }), 'b.txt': 'NOVA, HARNESS\n' }), novaHome({ config: { projects: { nova: { repo: 'someone/Nova Harness' } } } })).code, 1);
  assert.equal(scan(tree({ ...real, 'notes.md': 'NOVA, HARNESS\n' }), novaHome({ terms: `${name}\n` })).code, 1);
});

test("the real tree passes with this repository's own name as the live config's repo: what the cut-over makes of it", () => {
  const home = REAL_ALLOW.entries.find((e: { file?: string }) => e.file === 'src/releases.ts').value;
  const r = scan(ROOT, novaHome({ config: { projects: { nova: { repo: home } }, timeZone: 'UTC' } }));
  assert.equal(r.code, 0, r.out);
});

test('git ignores a terms file', () => {
  assert.match(readFileSync(join(ROOT, '.gitignore'), 'utf8'), /^public-terms\.txt$/m);
});

test('the scan and its lists are safety code: no check on itself or auto merge widens them alone', () => {
  for (const f of ['tools/leak-scan.mjs', 'public-allow.json', 'public-exclude.txt']) assert.ok(isProtected(f), f);
});

test("package.json's test script names no zone, so the suite runs on the machine's", () => {
  const { scripts } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.doesNotMatch(scripts.test, /\bTZ=/);
  assert.doesNotMatch(scripts.test, /[A-Z][a-z]+\/[A-Z][a-z]+/, 'no zone by name either');
});
