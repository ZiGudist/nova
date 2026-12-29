import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { formatBits, qrMatrix, qrRows, qrTerminal, rsDivisor, rsRemainder } from '../src/qr.ts';

test('Reed-Solomon codewords match the standard worked example (HELLO WORLD at 1-M)', () => {
  const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
  assert.deepEqual(rsRemainder(data, rsDivisor(10)), [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
});

test('format bits for level M and mask 0 are the published 101010000010010', () => {
  assert.equal(formatBits(0).toString(2).padStart(15, '0'), '101010000010010');
});

test('the smallest version that holds the text is chosen, up to version 10', () => {
  for (const [bytes, size] of [[14, 21], [15, 25], [26, 25], [27, 29], [62, 33], [63, 37], [213, 57]]) assert.equal(qrRows('x'.repeat(bytes)).length, size, `${bytes} bytes`);
  assert.throws(() => qrRows('x'.repeat(214)), /too long/);
});

test('finders, timing and the dark module sit where scanners look for them', () => {
  const m = qrMatrix('https://mac.tail1234.ts.net/#pair=ABCD2345'), n = m.length;
  const finder = ['1111111', '1000001', '1011101', '1011101', '1011101', '1000001', '1111111'];
  for (const [x0, y0] of [[0, 0], [n - 7, 0], [0, n - 7]]) {
    for (let y = 0; y < 7; y++) assert.equal(m[y0 + y].slice(x0, x0 + 7).map(d => (d ? '1' : '0')).join(''), finder[y]);
  }
  for (let i = 8; i < n - 8; i++) { assert.equal(m[6][i], i % 2 === 0); assert.equal(m[i][6], i % 2 === 0); }
  assert.equal(m[n - 8][8], true);
});

test('a pairing link encodes exactly as the code Apple Vision decoded', () => {
  // checked by decoding it with VNDetectBarcodesRequest when this encoder was written; any change to it must be checked the same way
  const rows = qrRows('https://mac.tail1234.ts.net/#pair=ABCD2345');
  assert.equal(createHash('sha256').update(rows.join('\n')).digest('hex'), 'd537b65646641acecb35b3b16e332ca6cb7756141de20d433078b60292cb8a0c');
});

test('the terminal version is dark on light whatever the theme, two rows to a line', () => {
  const rows = qrRows('HELLO'), out = qrTerminal(rows).split('\n');
  assert.equal(out.length, Math.ceil((rows.length + 4) / 2));
  assert.ok(out.every(l => l.endsWith('\x1b[0m')));
  assert.match(out[1], /\x1b\[30;/, 'a dark module on the second line, inside the quiet zone');
});
