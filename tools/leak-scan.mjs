// Checks what a public copy of Nova would hold for its owner's data: the tracked files minus public-exclude.txt, by their
// text, their names and their images' metadata. Its terms come from outside the repository at run time, from the live
// config and ~/.nova/public-terms.txt, so no list of private words is ever tracked; with neither, a contributor gets the
// general patterns alone. Any hit, and anything it can't read, exits 1: a scan that passes on what it never read is worse
// than none. It can read UTF-8 text and PNG, JPEG, GIF and WebP images, parsed part by part to their end; anything else
// counts as a file it can't read. So does a base64 data URI in a text, and metadata that isn't text or plain tags and
// numbers. An image's pixels and colour tables are the picture, and it reads no picture. It prints where, with the term
// masked.
//
// public-terms.txt holds one term a line, # for a comment. `key:ABC` means the ticket keys ABC-<number>.
// public-allow.json holds the few exact values that may stay, each with its reason. No entry skips a file.
//
// Usage: node tools/leak-scan.mjs [--require-terms] [--filter | --gate]
//   --require-terms  exits 1 unless it read the live config and the terms file, with at least one term from each
//   --filter         reads words on stdin and writes them back with each hit as [private]; on stderr, how many. Exits 2 when
//                    it can't prove them: it then writes nothing back
//   --gate           what Nova's gate asks (src/publicgate.ts): a JSON request on stdin, a JSON answer on stdout. Exits 0 when
//                    clean, 1 on a hit and 2 when nothing is proved. It reads a commit's objects, never a folder, and its
//                    lists are the ones beside this file, never those of the tree it judges
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { crc32 } from 'node:zlib';

const EXCLUDE_FILE = 'public-exclude.txt', ALLOW_FILE = 'public-allow.json', TERMS_FILE = 'public-terms.txt';
/** The release this file is in: what a gate takes its lists from. */
const RELEASE = fileURLToPath(new URL('..', import.meta.url));
/** What no line of public-exclude.txt may take out: the scan reads its own source, its test and its lists. */
const ALWAYS_READ = ['tools/leak-scan.mjs', 'test/leak-scan.test.ts', ALLOW_FILE, EXCLUDE_FILE];
/** Nova's local data by name: tracked by mistake it is a leak whatever it holds, and with no terms loaded nothing else would see it. */
const LOCAL_DATA = new Set([TERMS_FILE, 'nova.config.json', 'secrets.json', 'push-key.json', 'token', 'nova.db']);
/** Where an allowed fake key counts: a key of that exact value anywhere else is a leak. Plain code, so no list can widen it. */
const FAKE_KEYS_UNDER = 'test/';
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
/**
 * The chunks a PNG may hold, each with the most bytes its specification lets it hold: the standard ones tools write and
 * macOS's iDOT. One it doesn't know, or one larger than that, may hold anything, compressed or not.
 */
const PNG_CHUNKS = new Map(Object.entries({ IHDR: 13, PLTE: 768, IDAT: Infinity, IEND: 0, tRNS: 256, cHRM: 32, gAMA: 4, iCCP: Infinity, sBIT: 4, sRGB: 1, cICP: 4, mDCV: 24, cLLI: 8, mDCv: 24, cLLi: 8, tEXt: Infinity, zTXt: Infinity, iTXt: Infinity, bKGD: 6, pHYs: 9, eXIf: Infinity, tIME: 7, acTL: 8, fcTL: 26, fdAT: Infinity, iDOT: 64 }));
/** Its pixels, compressed: what they hold is the picture. */
const PNG_PIXELS = new Set(['IDAT', 'fdAT']);
/** The most bytes of compressed metadata it inflates: past this it isn't metadata. */
const MOST_INFLATED = 4 * 1024 * 1024;

const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const mask = s => (s.length <= 2 ? '*'.repeat(s.length) : `${s[0]}${'*'.repeat(s.length - 2)}${s.at(-1)}`);

// ---------- the general patterns ----------

/**
 * What stands between a URL's scheme and the "@" in front of it, which a password's ":" makes a login. Only what a login is
 * written with: a bracket, a comma, a pipe or any other mark ends the URL, so a port before it is no password.
 */
const URL_LOGIN = /[A-Za-z][A-Za-z0-9+.-]*:\/\/([A-Za-z0-9._~%!$*+:-]*)$/;
/**
 * A URL's login with a password (scheme://user:password@host), which is no address, while a URL's name alone
 * (scheme://name@host) is someone's; noreply addresses; and the domains set aside for examples and tests, which belong to no one.
 */
function notPrivateEmail(hit, at, text) {
  if (URL_LOGIN.exec(text.slice(Math.max(0, at - 300), at))?.[1].includes(':')) return true;
  const [local, domain] = hit.toLowerCase().split('@');
  return /^no-?reply$/.test(local) || /(^|\.)noreply\./.test(domain) || /(^|\.)example\.(com|org|net)$/.test(domain) || /\.(example|test|invalid|localhost)$/.test(domain);
}
// each takes a whole token, so a value with one more character is a different value; each length is bounded, so a long
// run of letters costs a straight read
const GENERAL = [
  { what: 'an Anthropic key', re: /sk-ant-[A-Za-z0-9_-]{20,}/g, key: true },
  { what: 'a GitHub token', re: /gh[pousr]_[A-Za-z0-9]{20,}/g, key: true },
  { what: 'a GitHub token', re: /github_pat_[A-Za-z0-9_]{20,}/g, key: true },
  { what: 'an AWS key', re: /AKIA[0-9A-Z]{16,}/g, key: true },
  { what: 'a Slack token', re: /xox[abprs]-[A-Za-z0-9-]{10,}/g, key: true },
  // the header with what follows it, however code spaces, indents, quotes or escapes the two apart: 16 characters of key
  // text, or the header lines of an encrypted key. A mention of the header before a short word holds no key
  { what: 'a private key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?:\\+[rn]|[^A-Za-z0-9]){0,200}(?:[A-Za-z0-9+/=]{16,}|Proc-Type:|Version:|Comment:)/g, key: true },
  { what: 'a private email', re: /[\p{L}\p{N}][\p{L}\p{N}._%+-]{0,63}@[\p{L}\p{N}-]{1,63}(?:\.[\p{L}\p{N}-]{1,63}){0,8}\.\p{L}{2,}/gu, skip: notPrivateEmail },
  { what: 'a home folder', re: /\/Users\/[A-Za-z0-9._-]+/g },
  { what: 'a tailnet host', re: /[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.ts\.net(?![A-Za-z0-9-])/gi },
];

// ---------- the terms ----------

/** What may follow a name written with its words joined and still be that name: a plural, where no further word goes on in its case, or a number. */
const NAME_GOES_ON = /^(?:e?s(?!\p{Ll})|E?S(?!\p{L})|\p{N})/u;

/** Words split where a name's capitals or punctuation split them: an identifier and a label of one name share them. */
const wordsOf = value => value.replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2').split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/**
 * Two words that happen to touch in an identifier, as the end of "error" and the start of "Card" spell a shorter word: no
 * hit, since it starts or ends inside a word. A whole name written with capitals, as MyClient for myclient, is one.
 */
function acrossWords(hit, at, body) {
  if (!/\p{Ll}\p{Lu}/u.test(hit)) return false;
  const insideAtStart = /[\p{Ll}\p{N}]/u.test(body[at - 1] ?? '') && /\p{Ll}/u.test(hit[0]);
  const insideAtEnd = /\p{Ll}/u.test(body[at + hit.length] ?? '') && !NAME_GOES_ON.test(body.slice(at + hit.length, at + hit.length + 16));
  return insideAtStart || insideAtEnd;
}
/** Where a hit starts a word: no letter or digit before it, or an identifier's capital, after a small letter or behind an acronym. */
function startsWord(hit, at, body) {
  const before = body[at - 1] ?? '';
  return !/[\p{L}\p{N}]/u.test(before) || (/\p{Lu}/u.test(hit[0]) && (/[\p{Ll}\p{N}]/u.test(before) || /\p{Ll}/u.test(hit[1] ?? '')));
}
/** Where a hit ends a word: no letter or digit after it, or an identifier's capital, after a small letter or starting a word of its own. */
function endsWord(hit, at, body) {
  const after = body[at + hit.length] ?? '';
  return !/[\p{L}\p{N}]/u.test(after) || (/\p{Lu}/u.test(after) && (/[\p{Ll}\p{N}]/u.test(hit.at(-1)) || /\p{Ll}/u.test(body[at + hit.length + 1] ?? '')));
}
/** A short word counts only whole: with no letter or digit beside it, or where an identifier's capitals start or end a word. */
const insideLongerWord = (hit, at, body) => !(startsWord(hit, at, body) && endsWord(hit, at, body));
/**
 * A name of several words with a short one at either end: that end counts only whole, as a short word does, so a label like
 * Work A isn't "workaround" and Go Client isn't "cargoClient". Its words joined may go on as a name does: BlueOxes, BlueOx2.
 */
function shortEndsInside(words) {
  const first = words[0].length < 4, last = words.at(-1).length < 4;
  return (hit, at, body) => (first && !startsWord(hit, at, body)) || (last && !endsWord(hit, at, body) && !(/^[\p{L}\p{N}]+$/u.test(hit) && NAME_GOES_ON.test(body.slice(at + hit.length, at + hit.length + 16))));
}
/** What stands between a name's words: punctuation, or the way a URL, a page or a string writes it. */
const BETWEEN = String.raw`(?:[^\p{L}\p{N}]|%[0-9A-Fa-f]{2}|&#?[A-Za-z0-9]+;|\\[nrt]|\\u[0-9A-Fa-f]{4}|\\x[0-9A-Fa-f]{2})`;
/**
 * The patterns of one term, which always match its own text. A path is matched as it is. One word is matched inside any
 * longer word, in any case, but a word under four letters only whole. Several words are matched in any case with any
 * punctuation between, so a label and its identifier are one term, except words that are all everyday ones: those are the
 * name only with their capitals or all in capitals, or joined up as an identifier, since in lower case they are plain English.
 */
function termPatterns(raw, ordinary) {
  const value = raw.normalize('NFC');
  if (value.startsWith('/') || value.startsWith('~')) return [{ re: new RegExp(esc(value), 'giu') }];
  const words = wordsOf(value);
  // as much punctuation as the term itself holds, and never less than a line break and its indent
  const gap = Math.max(16, ...(value.match(/[^\p{L}\p{N}]+/gu) ?? []).map(s => s.length));
  if (!words.length) return [];
  if (words.length === 1) return [{ re: new RegExp(esc(words[0]), 'giu'), skip: words[0].length < 4 ? insideLongerWord : acrossWords }];
  if (words.every(w => ordinary.has(w.toLowerCase()))) return [{ re: new RegExp(words.map(esc).join(`${BETWEEN}{1,${gap}}`), 'gu') }, { re: new RegExp(words.map(w => esc(w.toUpperCase())).join(`${BETWEEN}{1,${gap}}`), 'gu') }, { re: new RegExp(`(?<![\\p{L}\\p{N}])${words.map(esc).join('[_-]?')}`, 'giu') }];
  return [{ re: new RegExp(words.map(esc).join(`${BETWEEN}{0,${gap}}`), 'giu'), skip: shortEndsInside(words) }];
}
/** A ticket key of a team or a context, in a branch's lower case too: its letters alone may be an everyday word. */
const ticketPattern = key => ({ re: new RegExp(`(?<![A-Za-z0-9])${esc(key)}-\\d+`, 'gi') });

const map = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const text = v => (typeof v === 'string' && v.trim() ? v.trim() : null);
/** A time zone's city. A zone with none, like UTC, tells nothing. */
function cityOf(zone) {
  const z = text(zone);
  return z && z.includes('/') && !z.startsWith('Etc/') ? z.split('/').pop().replace(/_/g, ' ') : null;
}

/** Whether a repository's owner/name shows a name, by the name's own patterns: on that repository it is no secret. */
const shownBy = (value, repo, ordinary) => termPatterns(value, ordinary).some(p => [...repo.matchAll(p.re)].some(m => !p.skip?.(m[0], m.index, repo)));

/**
 * The private values a live config holds. Everyday words alone are no terms: `ordinary` applies only here, and only to a
 * whole value. `shown` leaves out a project's or a context's name that the repository being judged already shows; its
 * owner's name, its city, paths, hosts, accounts and ticket keys always count.
 */
function configValues(raw, shown = () => false) {
  const words = [], tickets = [];
  const word = v => { if (text(v)) words.push(text(v)); };
  const name = v => { if (text(v) && !shown(text(v))) words.push(text(v)); };
  word(raw.owner);
  word(cityOf(text(raw.timeZone) ?? Intl.DateTimeFormat().resolvedOptions().timeZone));
  for (const [key, p] of Object.entries(map(raw.projects))) {
    const repo = text(p?.repo);
    [key, p?.label, p?.context, repo, ...(repo ? repo.split('/') : [])].forEach(name);
    word(p?.path);
  }
  for (const [key, c] of Object.entries(map(raw.contexts))) {
    [key, c?.label].forEach(name);
    word(cityOf(c?.hours?.tz));
    for (const k of [c?.key, c?.linear]) if (text(k)) tickets.push(text(k));
  }
  for (const [key, a] of Object.entries(map(raw.accounts))) [key, a?.label, a?.configDir].forEach(word);
  word(raw.remote?.account);
  for (const s of Array.isArray(raw.remote?.sessions) ? raw.remote.sessions : []) word(s?.name);
  // a host may be saved with its port, and a contact as a link: the name is what would leak
  for (const h of Array.isArray(raw.phone?.hosts) ? raw.phone.hosts : []) word(typeof h === 'string' ? h.replace(/:\d+$/, '') : null);
  word(typeof raw.phone?.contact === 'string' ? raw.phone.contact.replace(/^(mailto:|https?:\/\/)/, '') : null);
  word(raw.connectors?.awsProfile);
  return { words, tickets };
}

// ---------- the allow-list ----------

/** public-allow.json, whole or not at all: a list that can't be read allows nothing, and fails the scan. */
function loadAllow(root, fail) {
  const empty = { entries: [], ordinary: new Set(), fakeKeys: new Set() };
  const path = join(root, ALLOW_FILE);
  if (!existsSync(path)) return empty;
  let raw;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch { fail(ALLOW_FILE, "can't be read as JSON"); return empty; }
  const reasoned = (o, where) => { if (!text(o?.reason)) { fail(ALLOW_FILE, `${where} gives no reason`); return false; } return true; };
  const entries = [];
  for (const [i, e] of (Array.isArray(raw.entries) ? raw.entries : []).entries()) {
    if (!reasoned(e, `entry ${i + 1}`)) continue;
    if (!text(e.value)) { fail(ALLOW_FILE, `entry ${i + 1} has no value`); continue; }
    if (e.file !== undefined && !text(e.file)) { fail(ALLOW_FILE, `entry ${i + 1} has an empty file`); continue; }
    entries.push({ value: e.value, file: e.file ?? null });
  }
  const ordinary = new Set(), fakeKeys = new Set();
  if (raw.ordinary !== undefined && reasoned(raw.ordinary, 'ordinary')) for (const w of raw.ordinary.words ?? []) ordinary.add(String(w).toLowerCase());
  if (raw.fakeKeys !== undefined && reasoned(raw.fakeKeys, 'fakeKeys')) for (const h of raw.fakeKeys.sha256 ?? []) {
    if (/^[0-9a-f]{64}$/.test(h)) fakeKeys.add(h); else fail(ALLOW_FILE, 'fakeKeys holds something that is no sha256');
  }
  return { entries, ordinary, fakeKeys };
}

/**
 * Where an allowed value stands in a text, as a whole token only: it never covers a longer name that starts or ends with
 * it. An entry with a file holds in that file, and in the allow-list, which has to name it.
 */
function allowedRanges(body, file, entries) {
  const out = [];
  for (const e of entries) {
    if (e.file && e.file !== file && file !== ALLOW_FILE) continue;
    // the list itself holds each value as JSON writes it
    const value = file === ALLOW_FILE ? JSON.stringify(e.value).slice(1, -1) : e.value;
    for (let at = body.indexOf(value); at >= 0; at = body.indexOf(value, at + 1)) {
      const end = at + value.length;
      // a value that opens with a word is whole only with no word before it; a path may stand inside a longer path
      if (at > 0 && /[A-Za-z0-9_]/.test(e.value[0]) && /[A-Za-z0-9_]/.test(body[at - 1])) continue;
      if (end < body.length && /[A-Za-z0-9_-]/.test(body[end])) continue;
      out.push([at, end]);
    }
  }
  return out;
}

// ---------- what a file holds ----------

/**
 * A binary part's strings, in the forms they take: as its bytes, as UTF-8, as UTF-16 of either byte order at either offset,
 * and with every NUL out, which reads an ASCII word in any of those (Windows writes its metadata tags in UTF-16).
 */
function readings(buf) {
  const pairs = b => b.subarray(0, b.length - b.length % 2), even = pairs(buf), odd = pairs(buf.subarray(1));
  return [buf.toString('latin1'), buf.toString('utf8'), Buffer.from(buf.filter(x => x !== 0)).toString('latin1'), ...[even, odd].flatMap(b => [b.toString('utf16le'), Buffer.from(b).swap16().toString('utf16le')])].map(s => s.normalize('NFC'));
}

const UTF8 = new TextDecoder('utf-8', { fatal: true });
const CONTROL = /[\0-\x08\x0b\x0e-\x1a\x1c-\x1f]/;
/** A base64 data URI, in any case and spacing a browser takes: what it holds is no text a read can see, and this scan decodes none. */
const BASE64_URI = /data:[^,]*;\s*base64\s*,/i;
/** A long run with no break in it, as hex or base64 is, which ImageMagick writes into a text chunk: its words are no text a read can see. */
const ENCODED_RUN = /[A-Za-z0-9+/=]{64,}/;
const cutShort = () => new Error('it is cut short');

/**
 * Bytes a tool wrote as text, in a form readings() sees through: once its NULs are out (UTF-16 of ASCII leaves none), no
 * control byte, and its high bytes UTF-8 or a few of Latin-1. Compressed data isn't, and a read would pass it unseen.
 */
function readsAsText(bytes) {
  const plain = Buffer.from(bytes.filter(x => x !== 0)), latin1 = plain.toString('latin1');
  if (CONTROL.test(latin1) || BASE64_URI.test(latin1) || ENCODED_RUN.test(latin1)) return false;
  try { UTF8.decode(plain); return true; } catch { return plain.filter(x => x >= 0x80).length * 4 <= plain.length; }
}
/** Metadata that must be text: it comes back to be read, or the file counts as one it can't read. */
function asText(bytes, what) {
  if (!readsAsText(bytes)) throw new Error(`its ${what} isn't text it can read`);
  return bytes;
}
/** Compressed metadata, all of it: inflating stops where the stream ends, and bytes after that would go unread. */
function inflated(bytes) {
  const { buffer, engine } = inflateSync(bytes, { maxOutputLength: MOST_INFLATED, info: true });
  if (engine.bytesWritten !== bytes.length) throw new Error('it holds bytes after a compressed stream');
  return buffer;
}

/** The bytes each of TIFF's value types takes, by its number. */
const TIFF_SIZES = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4];
/** Its types whose values are bytes, or text, rather than numbers. */
const TIFF_BYTES = new Set([1, 2, 6, 7]);
/** The tags that point at another list of tags: Exif's own, GPS's and interoperability's. */
const TIFF_LISTS = new Set([0x8769, 0x8825, 0xa005]);
/**
 * An Exif block, which is a small TIFF: each of its bytes must be its header, a tag or a tag's value, or a NUL between them.
 * A tag's bytes must be text beyond a few, and its numbers few, as a thumbnail or a maker's note aren't. Throws what it can't read.
 */
function checkExif(block) {
  const buf = block.toString('latin1', 0, 6) === 'Exif\0\0' ? block.subarray(6) : block, order = buf.toString('latin1', 0, 2);
  if (order !== 'II' && order !== 'MM') throw new Error('its Exif is no TIFF');
  const u16 = at => (order === 'II' ? buf.readUInt16LE(at) : buf.readUInt16BE(at)), u32 = at => (order === 'II' ? buf.readUInt32LE(at) : buf.readUInt32BE(at));
  if (u16(2) !== 42) throw new Error('its Exif is no TIFF');
  const named = new Uint8Array(buf.length).fill(1, 0, 8);
  const name = (at, size) => { if (at + size > buf.length) throw cutShort(); named.fill(1, at, at + size); };
  const lists = [u32(4)], seen = new Set();
  while (lists.length) {
    const list = lists.pop();
    if (!list || seen.has(list)) continue;
    if (seen.add(list).size > 16) throw new Error('its Exif holds more lists of tags than one ever does');
    const n = u16(list);
    name(list, 6 + 12 * n);
    for (let e = list + 2; e < list + 2 + 12 * n; e += 12) {
      const type = u16(e + 2), size = TIFF_SIZES[type] * u32(e + 4), at = size > 4 ? u32(e + 8) : e + 8;
      if (!TIFF_SIZES[type]) throw new Error("its Exif holds a type this scan doesn't know");
      if (size > 4) name(at, size);
      if (TIFF_LISTS.has(u16(e))) lists.push(u32(e + 8));
      if (TIFF_BYTES.has(type) ? size > 8 && !readsAsText(buf.subarray(at, at + size)) : size > 64) throw new Error("its Exif holds a tag's value that it can't read");
    }
    lists.push(u32(list + 2 + 12 * n));
  }
  if (buf.some((x, i) => x !== 0 && !named[i])) throw new Error('its Exif holds bytes no tag names');
}
/**
 * A colour profile's tags of plain numbers, with the most bytes each takes as real profiles write it. No lookup table is
 * here: its numbers could be anything, and a picture for a screen doesn't need one.
 */
const ICC_NUMBERS = new Map(Object.entries({ 'XYZ ': 20, para: 32, sf32: 44, 'sig ': 12, dtim: 20, view: 36, meas: 36, cicp: 12, chrm: 140, mmod: 40, vcgp: 64, vcgt: 8192, ndin: 8192 }));
/** The most tags a colour profile holds, and the most values in one of its curves. */
const ICC_MOST_TAGS = 64, ICC_MOST_CURVE = 32768;
/**
 * Text in big-endian UTF-16, as a profile's names are, in the scripts they are written in. Most of Unicode counts as letters
 * of some script, so a long run of compressed bytes reads as this rarely, and a short one somewhat more often.
 */
const UTF16_TEXT = /^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Thai}\p{Script=Devanagari}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Common}\p{Script=Inherited}\0\t\n\r]*$/u;
const readsAsUtf16 = bytes => bytes.length % 2 === 0 && UTF16_TEXT.test(Buffer.from(bytes).swap16().toString('utf16le'));
/** One tag of a colour profile by its type: numbers as few as that type has, a curve that only rises, or words. Throws any other. */
function checkIccTag(tag) {
  const type = tag.toString('latin1', 0, 4), no = () => new Error("its colour profile holds a tag this scan can't read");
  const words16 = bytes => { if (!readsAsUtf16(bytes)) throw no(); };
  if (ICC_NUMBERS.has(type)) {
    if (tag.length > ICC_NUMBERS.get(type)) throw no();
  } else if (type === 'curv') {
    const n = tag.readUInt32BE(8);
    if (n > ICC_MOST_CURVE || tag.length < 12 + 2 * n || tag.length > 12 + 2 * n + 3) throw no();
    for (let i = 1; i < n; i++) if (tag.readUInt16BE(12 + 2 * i) < tag.readUInt16BE(10 + 2 * i)) throw no();
  } else if (type === 'text') {
    asText(tag.subarray(8), 'colour profile');
  } else if (type === 'desc') {
    const ascii = 12 + tag.readUInt32BE(8), mac = ascii + 8 + 2 * tag.readUInt32BE(ascii + 4);
    asText(tag.subarray(12, ascii), 'colour profile');
    words16(tag.subarray(ascii + 8, mac));
    asText(tag.subarray(mac + 3), 'colour profile');
  } else if (type === 'mluc') {
    const n = tag.readUInt32BE(8), words = 16 + 12 * n;
    if (tag.readUInt32BE(12) !== 12 || words > tag.length) throw no();
    for (let r = 16; r < words; r += 12) if (!/^[A-Za-z\0]{4}$/.test(tag.toString('latin1', r, r + 4)) || tag.readUInt32BE(r + 4) + tag.readUInt32BE(r + 8) > tag.length) throw no();
    words16(tag.subarray(words));
  } else {
    throw no();
  }
}
/**
 * A colour profile, walked as an Exif block is: its header, then each byte a tag it can read or a NUL between them. So a
 * profile of lookup tables counts as one it can't read. A few numbers still go unchecked in the tags that hold them.
 */
function checkIcc(profile) {
  if (profile.length < 132 || profile.readUInt32BE(0) !== profile.length || profile.toString('latin1', 36, 40) !== 'acsp' || profile.subarray(100, 128).some(x => x !== 0)) throw new Error('its colour profile is no ICC profile');
  const count = profile.readUInt32BE(128), table = 132 + 12 * count;
  if (count > ICC_MOST_TAGS || table > profile.length) throw new Error('its colour profile is no ICC profile');
  const named = new Uint8Array(profile.length).fill(1, 0, table);
  for (let e = 132; e < table; e += 12) {
    const at = profile.readUInt32BE(e + 4), size = profile.readUInt32BE(e + 8);
    if (at + size > profile.length) throw cutShort();
    named.fill(1, at, at + size);
    checkIccTag(profile.subarray(at, at + size));
  }
  if (profile.some((x, i) => x !== 0 && !named[i])) throw new Error('its colour profile holds bytes no tag names');
}

/** A PNG's parts other than its pixels: every chunk it knows, compressed text inflated. Nothing may follow its end. */
function pngParts(buf) {
  const parts = [];
  let at = PNG.length, ended = false;
  while (!ended) {
    if (at + 12 > buf.length) throw cutShort();
    const len = buf.readUInt32BE(at), name = buf.toString('latin1', at + 4, at + 8);
    if (at + 12 + len > buf.length) throw cutShort();
    const data = buf.subarray(at + 8, at + 8 + len);
    if (crc32(buf.subarray(at + 4, at + 8 + len)) !== buf.readUInt32BE(at + 8 + len)) throw new Error('its PNG checksums are wrong');
    at += 12 + len;
    ended = name === 'IEND';
    if (!PNG_CHUNKS.has(name)) throw new Error("it holds a PNG chunk this scan doesn't know");
    if (len > PNG_CHUNKS.get(name)) throw new Error('it holds a PNG chunk larger than its kind can be');
    if (PNG_PIXELS.has(name)) continue;
    // how many parts the picture is cut into, then a reserved word, then numbers
    if (name === 'iDOT' && (len < 8 || data.readUInt32BE(0) > 64 || data.readUInt32BE(4) !== 0)) throw new Error('its iDOT is no iDOT');
    const nul = data.indexOf(0);
    if (name === 'zTXt' || name === 'iCCP') {
      const value = inflated(data.subarray(nul + 2));
      if (name === 'zTXt') asText(value, 'text'); else checkIcc(value);
      parts.push({ name, bytes: asText(data.subarray(0, nul), 'name') }, { name, bytes: value });
    } else if (name === 'iTXt') {
      let rest = nul + 3;
      for (let i = 0; i < 2; i++) rest = data.indexOf(0, rest) + 1;
      const value = data[nul + 1] === 1 ? inflated(data.subarray(rest)) : data.subarray(rest);
      asText(Buffer.concat([data.subarray(0, nul), data.subarray(nul + 3, rest)]), 'name');
      parts.push({ name, bytes: data.subarray(0, rest) }, { name, bytes: asText(value, 'text') });
    } else {
      if (name === 'tEXt') asText(data, 'text');
      if (name === 'eXIf') checkExif(data);
      if (data.length) parts.push({ name, bytes: data });
    }
  }
  if (at < buf.length) throw new Error('it holds bytes after its end');
  return parts;
}

/**
 * A Photoshop segment, which macOS writes too: 8BIM blocks, each a number, a name, a size and a value. A value is a digest
 * or the like, short, or IPTC's records, or text. A thumbnail isn't any of those. Throws what it can't read.
 */
function checkPhotoshop(data) {
  const value = (from, size) => { if (from + size > data.length) throw cutShort(); return data.subarray(from, from + size); };
  for (let at = 14; at < data.length;) {
    if (value(at, 4).toString('latin1') !== '8BIM') throw new Error("its Photoshop segment holds a block this scan doesn't know");
    asText(value(at + 7, value(at + 6, 1)[0]), 'Photoshop segment');
    const head = at + 6 + ((value(at + 6, 1)[0] + 2) & ~1), size = value(head, 4).readUInt32BE(), bytes = value(head + 4, size);
    at = head + 4 + size + (size & 1);
    if (size <= 16) continue;
    if (bytes[0] !== 0x1c) { asText(bytes, 'Photoshop segment'); continue; }
    for (let i = 0; i < size;) {
      if (bytes[i] !== 0x1c || i + 5 > size) throw new Error("its Photoshop segment holds a block this scan doesn't know");
      const n = bytes.readUInt16BE(i + 3), record = bytes.subarray(i + 5, i + 5 + n);
      if (record.length !== n) throw cutShort();
      if (n > 8) asText(record, 'Photoshop segment');
      i += 5 + n;
    }
  }
}
/** A JPEG application segment by what it says it is. Throws one it doesn't know, or holds what it can't read. Returns its parts. */
function jpegApp(name, data, icc) {
  const says = text => data.toString('latin1', 0, text.length) === text;
  if (says('JFIF\0') ? data.length !== 14 : says('Adobe') && data.length !== 12) throw new Error('its JPEG mark holds more than a mark');
  if (says('Exif\0\0')) checkExif(data);
  else if (says('http://ns.adobe.com/xap/1.0/\0')) asText(data, 'XMP');
  else if (says('Photoshop 3.0\0')) checkPhotoshop(data);
  else if (says('ICC_PROFILE\0')) { icc.push(data.subarray(14)); return []; }
  else if (!says('JFIF\0') && !says('Adobe')) throw new Error("it holds a JPEG segment this scan doesn't know");
  return [{ name, bytes: data }];
}
/** The frames it reads: baseline, extended and progressive, which is what a browser draws. */
const JPEG_FRAMES = new Set([0xc0, 0xc1, 0xc2]);
const JPEG_DHT = 0xc4, JPEG_SOS = 0xda, JPEG_DQT = 0xdb, JPEG_DRI = 0xdd;
/** The most tables, frames and scan headers a JPEG holds: a progressive one has a few dozen. */
const JPEG_MOST_SEGMENTS = 256;
/**
 * A JPEG's table, frame or scan header, each exactly as big as its own counts say, so nothing else fits in it. A quantisation
 * table holds no zero, and a Huffman table's codes fit their lengths and its symbols are all different. Throws any other.
 */
function checkJpegSegment(marker, data) {
  const no = () => new Error("its JPEG tables aren't what their counts say");
  if (marker === JPEG_DQT) {
    if (!data.length) throw no();
    for (let at = 0; at < data.length;) {
      const wide = data[at] >> 4, size = 64 * (wide + 1);
      if (wide > 1 || (data[at] & 15) > 3 || at + 1 + size > data.length) throw no();
      const table = data.subarray(at + 1, at + 1 + size);
      for (let i = 0; i < size; i += wide + 1) if (wide ? table.readUInt16BE(i) === 0 : table[i] === 0) throw no();
      at += 1 + size;
    }
  } else if (marker === JPEG_DHT) {
    if (!data.length) throw no();
    for (let at = 0; at < data.length;) {
      if (at + 17 > data.length || data[at] >> 4 > 1 || (data[at] & 15) > 3) throw no();
      let codes = 0, total = 0;
      for (let length = 1; length <= 16; length++) {
        total += data[at + length];
        codes = codes * 2 + data[at + length];
        if (codes > 2 ** length) throw no();
      }
      if (at + 17 + total > data.length || new Set(data.subarray(at + 17, at + 17 + total)).size !== total) throw no();
      at += 17 + total;
    }
  } else if (marker === JPEG_SOS || JPEG_FRAMES.has(marker)) {
    const n = data[marker === JPEG_SOS ? 0 : 5];
    if (!(n >= 1 && n <= 4) || data.length !== (marker === JPEG_SOS ? 4 + 2 * n : 6 + 3 * n)) throw no();
  } else if (marker !== JPEG_DRI || data.length !== 2) {
    throw marker === JPEG_DRI ? no() : new Error("it holds a JPEG segment this scan doesn't know");
  }
}
/**
 * A JPEG's parts other than its pixels: every segment, each by what it is, up to its end, and nothing after that. Its scans'
 * compressed pixels run from each scan's header to the next marker; a stuffed FF 00 and a restart are bytes of them.
 */
function jpegParts(buf) {
  const parts = [], icc = [];
  let at = 2, segments = 0;
  for (;;) {
    if (at >= buf.length) throw cutShort();
    if (buf[at] !== 0xff) throw new Error('its segments do not follow each other');
    while (buf[at + 1] === 0xff) at++;
    const marker = buf[at + 1];
    at += 2;
    if (marker === 0xd9) break;
    if (at + 2 > buf.length) throw cutShort();
    const size = buf.readUInt16BE(at);
    if (size < 2 || at + size > buf.length) throw cutShort();
    const data = buf.subarray(at + 2, at + size), name = marker === 0xfe ? 'COM' : marker >= 0xe0 && marker <= 0xef ? `APP${marker - 0xe0}` : `segment ${marker.toString(16)}`;
    at += size;
    if (marker === 0xfe) parts.push({ name, bytes: asText(data, 'comment') });
    else if (marker >= 0xe0 && marker <= 0xef) parts.push(...jpegApp(name, data, icc));
    else {
      checkJpegSegment(marker, data);
      if (++segments > JPEG_MOST_SEGMENTS) throw new Error('it holds more JPEG tables than one ever does');
      parts.push({ name, bytes: data });
    }
    if (marker !== JPEG_SOS) continue;
    for (;;) {
      at = buf.indexOf(0xff, at);
      if (at < 0 || at + 1 >= buf.length) throw cutShort();
      if (buf[at + 1] !== 0 && (buf[at + 1] < 0xd0 || buf[at + 1] > 0xd7)) break;
      at += 2;
    }
  }
  if (at < buf.length) throw new Error('it holds bytes after its end');
  if (icc.length) { const profile = Buffer.concat(icc); checkIcc(profile); parts.push({ name: 'colour profile', bytes: profile }); }
  return parts;
}

/**
 * A GIF's parts other than its pictures: each extension's data, joined over its blocks so no word breaks there, up to its
 * end, and nothing after that. Its colour tables and each frame's compressed pixels are the picture.
 */
function gifParts(buf) {
  const parts = [], colours = flags => (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0);
  const blocks = from => {
    const data = [];
    for (let at = from; ;) {
      if (at >= buf.length || at + 1 + buf[at] > buf.length) throw cutShort();
      const size = buf[at];
      if (!size) return { data, end: at + 1 };
      data.push(buf.subarray(at + 1, at + 1 + size));
      at += 1 + size;
    }
  };
  if (buf.length < 13) throw cutShort();
  let at = 13 + colours(buf[10]);
  for (;;) {
    if (at >= buf.length) throw cutShort();
    const kind = buf[at++];
    if (kind === 0x3b) break;
    if (kind === 0x2c) {
      if (at + 9 > buf.length) throw cutShort();
      at = blocks(at + 9 + colours(buf[at + 8]) + 1).end;
      continue;
    }
    if (kind !== 0x21 || at >= buf.length) throw new Error("it holds a GIF block this scan doesn't know");
    const label = buf[at], { data, end } = blocks(at + 1), joined = Buffer.concat(data);
    at = end;
    if (label === 0xf9) { if (joined.length !== 4) throw new Error('its graphic control is no graphic control'); continue; }
    if (label === 0xfe) parts.push({ name: 'comment', bytes: asText(joined, 'comment') });
    // both open with a block of a fixed size: a position and colours, or an application's name and code
    else if (label === 0x01) { asText(joined.subarray(12), 'plain text'); parts.push({ name: 'plain text', bytes: joined }); }
    else if (label === 0xff) parts.push({ name: 'application', bytes: joined.length <= 11 + 8 ? joined : asText(joined, "application's data") });
    else throw new Error("it holds a GIF extension this scan doesn't know");
  }
  if (at < buf.length) throw new Error('it holds bytes after its end');
  return parts;
}

/** The fixed sizes of a WebP's two chunks of plain numbers. */
const WEBP_SIZES = { VP8X: 10, ANIM: 6 };
/** A WebP's parts other than its pixels: each chunk by what it is, a frame's chunks inside it, and nothing after its end. */
function webpParts(buf) {
  if (buf.length < 12) throw cutShort();
  if (buf.readUInt32LE(4) + 8 > buf.length) throw cutShort();
  if (buf.readUInt32LE(4) + 8 < buf.length) throw new Error('it holds bytes after its end');
  const parts = [];
  const walk = (from, end, inFrame) => {
    for (let at = from; at < end;) {
      if (at + 8 > end) throw cutShort();
      const name = buf.toString('latin1', at, at + 4).replace(/ $/, ''), len = buf.readUInt32LE(at + 4), start = at + 8;
      if (start + len > end) throw cutShort();
      const data = buf.subarray(start, start + len);
      if (len & 1 && buf[start + len]) throw new Error('it holds a byte in the padding between its chunks');
      at = start + len + (len & 1);
      if (['VP8', 'VP8L', 'ALPH'].includes(name)) continue;
      if (name === 'ANMF' && !inFrame) {
        if (len < 16) throw cutShort();
        parts.push({ name, bytes: data.subarray(0, 16) });
        walk(start + 16, start + len, true);
        continue;
      }
      if (inFrame || !['VP8X', 'ANIM', 'ICCP', 'EXIF', 'XMP'].includes(name)) throw new Error("it holds a WebP chunk this scan doesn't know");
      if (name in WEBP_SIZES && len !== WEBP_SIZES[name]) throw new Error('it holds a WebP chunk larger than its kind can be');
      if (name === 'ICCP') checkIcc(data);
      if (name === 'EXIF') checkExif(data);
      if (name === 'XMP') asText(data, 'XMP');
      parts.push({ name, bytes: data });
    }
  };
  walk(12, buf.length, false);
  return parts;
}

/** The images it reads, by their first bytes. Each reader parses the whole file and throws what it can't, so those bytes prove nothing. */
const IMAGES = [
  { kind: 'PNG', is: b => b.subarray(0, PNG.length).equals(PNG), parts: pngParts },
  { kind: 'JPEG', is: b => b.subarray(0, 3).toString('hex') === 'ffd8ff', parts: jpegParts },
  { kind: 'GIF', is: b => /^GIF8[79]a/.test(b.toString('latin1', 0, 6)), parts: gifParts },
  { kind: 'WebP', is: b => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP', parts: webpParts },
];

/**
 * A file's text, or null when it isn't text. What isn't UTF-8 with no control bytes can hide a word from a read: compressed
 * data, a font, UTF-16. A PDF can be all ASCII, and its streams still compressed.
 */
function textOf(buf) {
  let s;
  try { s = UTF8.decode(buf); } catch { return null; }
  return CONTROL.test(s) || s.startsWith('%PDF-') ? null : s.normalize('NFC');
}

/** What to read in one tracked file: its parts, each with how a place in it is named. Throws what it can't read. */
function partsOf(path, file) {
  const st = lstatSync(path);
  if (st.isSymbolicLink()) return [{ body: readlinkSync(path), where: () => `${file} (where its link goes)` }];
  if (!st.isFile()) throw new Error('it is not a file');
  return partsOfBytes(readFileSync(path), file);
}

/** What to read in one file's bytes, wherever they came from. */
function partsOfBytes(buf, file) {
  const body = textOf(buf);
  if (body !== null) {
    const line = i => body.slice(0, i).split('\n').length, uri = BASE64_URI.exec(body);
    if (uri) throw new Error(`it holds a base64 data URI at line ${line(uri.index)}, which this scan doesn't decode`);
    return [{ body, where: i => `${file}:${line(i)}` }];
  }
  const image = IMAGES.find(i => i.is(buf));
  if (!image) throw new Error('it is neither UTF-8 text nor a PNG, JPEG, GIF or WebP');
  return image.parts(buf).flatMap(p => readings(p.bytes).map(reading => ({ body: reading, where: () => `${file} (${image.kind} ${p.name})` })));
}

// ---------- the scan ----------

function scan(argv) {
  const bad = argv.filter(a => !['--require-terms', '--filter', '--gate'].includes(a));
  if (bad.length) { console.log(`leak-scan: I don't know ${bad.length === 1 ? 'that option' : 'those options'}. Usage: node tools/leak-scan.mjs [--require-terms] [--filter | --gate]`); return 1; }
  const filtering = argv.includes('--filter'), request = argv.includes('--gate') ? JSON.parse(readFileSync(0, 'utf8')) : null;
  const requireTerms = argv.includes('--require-terms') || request?.requireTerms === true;
  // anything git set for a hook must not point the listing at another tree, and what git shows is what a push sends: no
  // replaced objects
  const env = { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX']) delete env[k];
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { env, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  let root = RELEASE;
  if (!filtering && !request) try { root = git(process.cwd(), 'rev-parse', '--show-toplevel').toString().trim(); } catch { console.log("leak-scan: this isn't a git checkout, so it can't tell what is tracked."); return 1; }

  const problems = [], fail = (where, what) => problems.push(`${where}: ${what}`);
  const allow = loadAllow(root, fail);
  const novaHome = resolve((process.env.NOVA_HOME || '~/.nova').replace(/^~(?=$|\/)/, homedir()));
  const livePath = join(novaHome, 'nova.config.json');
  // where Nova itself looks for it: NOVA_CONFIG, else its own folder, else (before the first switch) the checkout's
  const configPath = process.env.NOVA_CONFIG || (existsSync(livePath) ? livePath : join(root, 'nova.config.json'));
  const termsPath = join(novaHome, TERMS_FILE);

  const matchers = [...GENERAL], seen = new Set();
  const addMatcher = (p, what) => { const k = `${p.re.flags}/${p.re.source}`; if (!seen.has(k)) { seen.add(k); matchers.push({ what, ...p }); } };
  let fromConfig = 0, fromFile = 0, readConfig = false, readTerms = false;

  if (request?.config || existsSync(configPath)) {
    try {
      const raw = request?.config ?? JSON.parse(readFileSync(configPath, 'utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('no object');
      readConfig = true;
      const { words, tickets } = configValues(raw, request?.publicName ? v => shownBy(v, request.publicName, allow.ordinary) : undefined);
      for (const v of words) {
        // a value the allow-list lets stand in any file is public already: as a term it would hit its words with only punctuation between, in code that means something else
        if (allow.ordinary.has(v.toLowerCase()) || allow.entries.some(e => !e.file && e.value === v)) continue;
        const res = termPatterns(v, allow.ordinary);
        if (res.length) fromConfig++;
        for (const p of res) addMatcher(p, 'a term from the live config');
      }
      for (const k of tickets) { fromConfig++; addMatcher(ticketPattern(k), 'a ticket key from the live config'); }
    } catch (e) { fail('the live config', `can't be read (${e.code ?? 'it is not a JSON object'}), so its terms would go unchecked`); }
  }
  if (existsSync(termsPath)) {
    try {
      readTerms = true;
      for (const line of readFileSync(termsPath, 'utf8').split('\n')) {
        const t = line.trim();
        if (!t || t.startsWith('#')) continue;
        const key = /^key:(.+)$/.exec(t)?.[1];
        const res = key ? [ticketPattern(key.trim())] : termPatterns(t, allow.ordinary);
        if (res.length) fromFile++;
        for (const p of res) addMatcher(p, `a term from ${TERMS_FILE}`);
      }
    } catch (e) { readTerms = false; fail(TERMS_FILE, `can't be read (${e.code ?? 'unknown'}), so its terms would go unchecked`); }
  }
  if (requireTerms) {
    if (!fromConfig) fail('--require-terms', readConfig ? 'the live config gave no term' : "there is no live config it could read");
    if (!fromFile) fail('--require-terms', readTerms ? `${TERMS_FILE} gave no term` : `there is no ${TERMS_FILE} it could read`);
  }

  // what counts as a hit here too: a term's letters inside a longer word leave a path as it is, so it can be found
  const shown = where => matchers.reduce((s, m) => s.replace(m.re, (x, at, whole) => (m.skip?.(x, at, whole) ? x : mask(x))), where);
  if (filtering) return filterStdin(matchers, problems);
  if (request) return answerGate(request, { matchers, allow, problems, shown, git, env });
  const fakeKeysUsed = new Set();
  const read = (body, file, where) => {
    const ranges = allowedRanges(body, file, allow.entries);
    for (const m of matchers) for (const hit of body.matchAll(m.re)) {
      const at = hit.index, end = at + hit[0].length;
      if (m.skip?.(hit[0], at, body)) continue;
      if (ranges.some(([a, b]) => a <= at && end <= b)) continue;
      if (m.key) {
        const sha = createHash('sha256').update(hit[0]).digest('hex');
        if (allow.fakeKeys.has(sha) && file.startsWith(FAKE_KEYS_UNDER)) { fakeKeysUsed.add(sha); continue; }
      }
      fail(shown(where(at)), `${mask(hit[0])} is ${m.what}`);
    }
  };

  let excluded = [];
  try { excluded = readFileSync(join(root, EXCLUDE_FILE), 'utf8').split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#')); } catch (e) { if (e.code !== 'ENOENT') fail(EXCLUDE_FILE, `can't be read (${e.code})`); }
  for (const f of excluded) if (ALWAYS_READ.includes(f)) fail(EXCLUDE_FILE, `${f} is always read, so it can't be listed`);
  const out = new Set(excluded.filter(f => !ALWAYS_READ.includes(f)));
  const files = [...new Set(git(root, 'ls-files', '-z').toString('utf8').split('\0').filter(Boolean))].filter(f => !out.has(f));
  if (!files.length) fail('the tree', 'no tracked file to read: a scan of nothing proves nothing');

  for (const file of files) {
    if (LOCAL_DATA.has(basename(file).toLowerCase())) fail(shown(file), 'is local data, which is never tracked');
    read(file.normalize('NFC'), file, () => `${file} (its name)`);
    try {
      for (const p of partsOf(join(root, file), file)) read(p.body, file, p.where);
    } catch (e) { fail(shown(file), `can't be read (${e.code ?? e.message}), so it isn't proved clean`); }
  }

  const said = [...new Set(problems)];
  for (const p of said) console.log(p);
  const stale = allow.fakeKeys.size - fakeKeysUsed.size;
  if (stale > 0) console.log(`leak-scan: ${stale} of the allowed fake keys ${stale === 1 ? 'is' : 'are'} no longer under ${FAKE_KEYS_UNDER}: take ${stale === 1 ? 'it' : 'them'} out of ${ALLOW_FILE}.`);
  const sources = !readConfig && !readTerms ? 'general patterns only: no live config and no public-terms.txt'
    : `general patterns and ${fromConfig + fromFile} terms: ${readConfig ? `${fromConfig} from the live config` : 'no live config'}, ${readTerms ? `${fromFile} from ${TERMS_FILE}` : `no ${TERMS_FILE}`}`;
  console.log(`leak-scan: ${said.length ? `${said.length} ${said.length === 1 ? 'problem' : 'problems'}` : 'clean'} in ${files.length} ${files.length === 1 ? 'file' : 'files'}, ${sources}.`);
  return said.length ? 1 : 0;
}

// ---------- words: a title, a description, a comment ----------

const PRIVATE = '[private]';
/** Format characters, which a reader never sees: a zero-width space inside a word doesn't hide it. */
const INVISIBLE = /\p{Cf}/gu;
/** A base64 data URI in words: no read sees through it, so it goes as a hit would. */
const DATA_URI = { what: 'a base64 data URI', re: /data:[^,\s]*;\s*base64\s*,\s*[A-Za-z0-9+/=_-]*(?:\s+[A-Za-z0-9+/=_-]{16,})*/gi };

/**
 * Words with each hit taken out, read whole, since what counts as a hit depends on what stands beside it. No allow-list
 * here: it says what may stay in the tree, by the file. Taking a hit out changes what stands beside the next, so it reads
 * again until nothing is left. Throws what it can't finish.
 */
function filtered(words, matchers) {
  let body = String(words).normalize('NFC'), count = 0;
  const hits = new Set(), plain = body.replace(INVISIBLE, '');
  if (plain !== body && matchers.some(m => [...plain.matchAll(m.re)].some(hit => !m.skip?.(hit[0], hit.index, plain)))) body = plain;
  for (let pass = 0; pass < 8; pass++) {
    const tokens = [...body.matchAll(/\[private\]/g)].map(t => [t.index, t.index + PRIVATE.length]), ranges = [];
    for (const m of [...matchers, DATA_URI]) for (const hit of body.matchAll(m.re)) {
      const at = hit.index, end = at + hit[0].length;
      if (m.skip?.(hit[0], at, body) || tokens.some(([a, b]) => a <= at && end <= b)) continue;
      ranges.push([at, end]);
      hits.add(`${mask(hit[0])} is ${m.what}`);
    }
    if (!ranges.length) return { text: body, count, hits: [...hits] };
    const merged = [];
    for (const [a, b] of ranges.sort((x, y) => x[0] - y[0])) {
      const last = merged.at(-1);
      if (last && a <= last[1]) last[1] = Math.max(last[1], b); else merged.push([a, b]);
    }
    count += merged.length;
    for (const [a, b] of merged.reverse()) body = body.slice(0, a) + PRIVATE + body.slice(b);
  }
  throw new Error('its words kept holding hits');
}

function filterStdin(matchers, problems) {
  if (problems.length) { for (const p of problems) console.error(p); console.error('leak-scan: nothing is proved, so no words come back.'); return 2; }
  const out = filtered(readFileSync(0, 'utf8'), matchers);
  process.stdout.write(out.text);
  console.error(`leak-scan: ${out.count} ${out.count === 1 ? 'hit' : 'hits'} taken out.`);
  return 0;
}

// ---------- what a push would send ----------

/** A tree's entries, from git ls-tree -z, whole whatever a name holds. A name that isn't UTF-8 can hide a word from a read. */
function treeEntries(listing) {
  const out = [];
  for (let at = 0; at < listing.length;) {
    const end = listing.indexOf(0, at), tab = listing.indexOf(9, at);
    const [mode, type, id] = listing.toString('latin1', at, tab).split(' '), bytes = listing.subarray(tab + 1, end);
    let path, unreadName = false;
    try { path = UTF8.decode(bytes); } catch { path = bytes.toString('latin1'); unreadName = true; }
    out.push({ mode, type, id, path, unreadName });
    at = end + 1;
  }
  return out;
}

/** The blobs of these ids, read as one: an id git hasn't got stays out, and reads as a file it can't read. */
function readBlobs(repo, ids, env) {
  const blobs = new Map();
  if (!ids.length) return blobs;
  const out = execFileSync('git', ['-C', repo, 'cat-file', '--batch'], { env, input: `${ids.join('\n')}\n`, maxBuffer: 1024 ** 3, stdio: ['pipe', 'pipe', 'ignore'] });
  for (let at = 0, i = 0; at < out.length && i < ids.length; i++) {
    const nl = out.indexOf(10, at), [id, type, size] = out.toString('latin1', at, nl).split(' ');
    if (type !== 'blob') { at = nl + 1; continue; }
    blobs.set(id, out.subarray(nl + 1, nl + 1 + Number(size)));
    at = nl + 1 + Number(size) + 1;
  }
  return blobs;
}

/** What is a hit in one text of one file, by the lists; with no file, by none of them: a commit's words aren't the tree's. */
function hitsIn(body, file, { matchers, allow }) {
  const out = [], plain = body.replace(INVISIBLE, '');
  for (const text of plain === body ? [body] : [body, plain]) {
    const ranges = file === null ? [] : allowedRanges(text, file, allow.entries);
    for (const m of file === null ? [...matchers, DATA_URI] : matchers) for (const hit of text.matchAll(m.re)) {
      const at = hit.index, end = at + hit[0].length;
      if (m.skip?.(hit[0], at, text) || ranges.some(([a, b]) => a <= at && end <= b)) continue;
      if (m.key && file?.startsWith(FAKE_KEYS_UNDER) && allow.fakeKeys.has(createHash('sha256').update(hit[0]).digest('hex'))) continue;
      out.push({ at, value: hit[0], what: m.what });
    }
  }
  return out;
}

/**
 * What a push of `judged` would send that `since` doesn't hold, by its commits: each one's message, names and addresses, and
 * every path and blob in each one's tree, since a commit keeps what a later one took out. The blobs and names in the trees
 * these commits were built on aren't new: a value a base copy of that path holds, or a name its tree holds, doesn't count, and
 * a renamed file has no base copy. With `wholeTree`, every file at `judged` is read too, with no such exception.
 */
function judgeCommits(t, c) {
  const lines = [], said = new Set(), found = new Set(), { shown, git, env } = c;
  const line = (kind, text) => { if (!said.has(text)) { said.add(text); lines.push({ kind, line: text }); } };
  const list = rev => treeEntries(git(t.repo, 'ls-tree', '-r', '-z', '--full-tree', rev));
  const revs = git(t.repo, 'rev-list', '--topo-order', '--reverse', '--boundary', t.judged, ...t.since.map(s => `^${s}`)).toString().split('\n').filter(Boolean);
  const commits = revs.filter(r => !r.startsWith('-')), bases = [...new Set([...t.since, ...revs.filter(r => r.startsWith('-')).map(r => r.slice(1))])];
  // the public tree has no list: there nothing is left out
  const listed = t.excludes && existsSync(join(RELEASE, EXCLUDE_FILE)) ? readFileSync(join(RELEASE, EXCLUDE_FILE), 'utf8') : '';
  const skipped = new Set(listed.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#') && !ALWAYS_READ.includes(l)));

  const base = new Map();
  for (const rev of bases) for (const e of list(rev)) { if (!base.has(e.path)) base.set(e.path, new Set()); base.get(e.path).add(e.id); }
  const baseNames = [...base.keys()].join('\n').normalize('NFC');
  const added = new Map();
  for (const commit of commits) for (const e of list(commit)) {
    const key = `${e.mode} ${e.id} ${e.path}`;
    if (!skipped.has(e.path) && !base.get(e.path)?.has(e.id) && !added.has(key)) added.set(key, { ...e, commit });
  }
  const tree = t.wholeTree ? list(t.judged).filter(e => !skipped.has(e.path)) : [];
  const copies = [...added.values()].flatMap(e => [...base.get(e.path) ?? []]);
  const blobs = readBlobs(t.repo, [...new Set([...added.values(), ...tree].filter(e => e.type === 'blob').map(e => e.id).concat(copies))], env);
  const baseHolds = (path, value) => [...base.get(path) ?? []].some(id => {
    try { return partsOfBytes(blobs.get(id), path).some(p => p.body.includes(value)); } catch { return false; }
  });
  const read = (e, commit) => {
    const at = commit ? `${commit.slice(0, 7)} ` : '', file = e.path;
    if (e.unreadName) return line('unread', `${at}a file name that isn't UTF-8 can't be read, so it isn't proved clean`);
    if (!commit || !base.has(file)) {
      if (LOCAL_DATA.has(basename(file).toLowerCase())) line('term', `${at}${shown(file)}: is local data, which is never tracked`);
      for (const h of hitsIn(file.normalize('NFC'), file, c)) if (!commit || !baseNames.includes(h.value)) line('term', `${at}${shown(file)} (its name): ${mask(h.value)} is ${h.what}`);
    }
    try {
      if (e.type !== 'blob') throw new Error('it is a submodule');
      const buf = blobs.get(e.id);
      if (!buf) throw new Error('git has not got it');
      const parts = e.mode === '120000' ? [{ body: buf.toString('utf8'), where: () => `${file} (where its link goes)` }] : partsOfBytes(buf, file);
      for (const p of parts) for (const h of hitsIn(p.body, file, c)) {
        const key = `${file}\0${h.value}`;
        if (found.has(key) || (commit && baseHolds(file, h.value))) continue;
        found.add(key);
        line('term', `${at}${shown(p.where(h.at))}: ${mask(h.value)} is ${h.what}`);
      }
    } catch (err) { line('unread', `${at}${shown(file)}: can't be read (${err.code ?? err.message}), so it isn't proved clean`); }
  };
  for (const e of added.values()) read(e, e.commit);
  for (const e of tree) read(e, null);

  const log = commits.length ? execFileSync('git', ['-C', t.repo, 'log', '--no-show-signature', '--no-walk=unsorted', '--stdin', '-z', '--format=%H%x00%an%x00%ae%x00%cn%x00%ce%x00%B'], { env, input: `${commits.join('\n')}\n`, maxBuffer: 256 * 1024 * 1024, stdio: ['pipe', 'pipe', 'ignore'] }).toString('utf8').split('\0') : [];
  for (let i = 0; i + 6 <= log.length; i += 6) {
    const [sha, author, authorMail, committer, committerMail, message] = log.slice(i, i + 6), short = sha.slice(0, 7);
    for (const [who, name, mail] of [['author', author, authorMail], ['committer', committer, committerMail]]) {
      if (mail.toLowerCase() !== t.identity.address.toLowerCase()) line('address', `${short}: its ${who}'s address, ${mask(mail)}, isn't this account's noreply address`);
      if (name !== t.identity.name) for (const h of hitsIn(name.normalize('NFC'), null, c)) line('term', `${short}: its ${who}'s name holds ${mask(h.value)}, ${h.what}`);
    }
    // whole, and with its subject and body joined, for a word split across the two
    const body = message.normalize('NFC').trimEnd(), [subject, ...rest] = body.split(/\n[ \t]*\n/);
    for (const words of rest.length ? [body, `${subject}${rest.join('\n\n')}`] : [body]) for (const h of hitsIn(words, null, c)) line('term', `${short}: its message holds ${mask(h.value)}, ${h.what}`);
  }
  return lines;
}

/** One answer on stdout, whole, and the exit code that goes with it. Whatever else ends this run leaves no answer, which proves nothing. */
function answerGate(request, c) {
  const reply = (code, o) => { console.log(JSON.stringify(o)); return code; };
  if (c.problems.length) return reply(2, { verdict: 'unproved', why: c.problems.join('; ').slice(0, 500) });
  if (request.texts) return reply(0, { verdict: 'clean', texts: request.texts.map(t => filtered(t, c.matchers)) });
  const lines = judgeCommits(request.tree, c);
  return lines.length ? reply(1, { verdict: 'hits', lines }) : reply(0, { verdict: 'clean' });
}

try { process.exitCode = scan(process.argv.slice(2)); } catch (e) {
  // no message of a failed read goes out as it is: JSON's quote the file they choke on
  console.log(`leak-scan: it stopped (${e.code ?? e.name}), so nothing is proved.`);
  process.exitCode = process.argv.includes('--gate') || process.argv.includes('--filter') ? 2 : 1;
}
