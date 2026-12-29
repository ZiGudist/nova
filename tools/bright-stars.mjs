// Writes web/stars.js, the stars on Nova's sphere on Home, from the Yale Bright Star Catalogue as NASA's HEASARC serves
// it: every star of visual magnitude 4.9 or brighter, with its place (J2000), its magnitude and its B−V colour.
//
// Usage: curl -O https://heasarc.gsfc.nasa.gov/FTP/heasarc/dbase/tdat_files/heasarc_bsc5p.tdat.gz
//        node tools/bright-stars.mjs heasarc_bsc5p.tdat.gz
import { readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

const LIMIT = 4.9;
const [file] = process.argv.slice(2);
if (!file) { console.error('usage: node tools/bright-stars.mjs heasarc_bsc5p.tdat.gz'); process.exit(1); }
const raw = readFileSync(file);
const text = (file.endsWith('.gz') ? gunzipSync(raw) : raw).toString('latin1');
const head = text.slice(0, text.indexOf('<DATA>'));
const exported = /^# LAST MODIFIED: (\S+)/m.exec(head)?.[1] ?? 'unknown';
// the columns, in the order each row has them
const fields = /^line\[1\] = (.+)$/m.exec(head)[1].trim().split(/\s+/);
const col = name => { const i = fields.indexOf(name); if (i < 0) throw new Error(`no ${name} column`); return i; };
const [HR, RA, DEC, V, BV] = ['hr', 'ra', 'dec', 'vmag', 'bv_color'].map(col);
const num = s => (s.trim() === '' ? null : Number(s));
const rows = text.slice(text.indexOf('<DATA>') + 6, text.indexOf('<END>')).split('\n').filter(Boolean).map(l => l.split('|'));
// the 14 entries that aren't stars (novae, star clusters and M31) have no magnitude, so the limit leaves them out
const stars = rows.map(r => ({ hr: num(r[HR]), ra: num(r[RA]), dec: num(r[DEC]), v: num(r[V]), bv: num(r[BV]) }))
  .filter(s => s.v != null && s.v <= LIMIT && s.ra != null && s.dec != null)
  .sort((a, b) => a.v - b.v || a.hr - b.hr);
const round = x => (x == null ? 'null' : String(Math.round(x * 100) / 100));
const out = `// The stars on Nova's sphere: the ${stars.length.toLocaleString('en')} stars of visual magnitude ${LIMIT} or brighter in the Yale Bright Star Catalogue,
// 5th revised edition (Hoffleit & Warren 1991; CDS catalogue V/50), as NASA's HEASARC serves it: heasarc_bsc5p, last
// modified ${exported} (https://heasarc.gsfc.nasa.gov/W3Browse/star-catalog/bsc5p.html). Public domain. Written by
// tools/bright-stars.mjs; the catalogue's 14 entries that aren't stars (novae, star clusters and M31) are left out.
// Each star is [right ascension, declination, visual magnitude, B−V colour index]: its place in degrees (J2000), and
// B−V null where the catalogue has none. Brightest first. A double the catalogue lists as two stars, such as α Centauri
// A and B, stays two.
export const STARS = [
${stars.map(s => `[${round(s.ra)},${round(s.dec)},${round(s.v)},${round(s.bv)}]`).join(',\n')},
];
`;
writeFileSync(new URL('../web/stars.js', import.meta.url), out);
console.log(`${stars.length} stars, V ≤ ${LIMIT}, ${stars.filter(s => s.bv == null).length} without B−V`);
