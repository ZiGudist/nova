// PNG and animated PNG with nothing but Node's zlib, for the README's images. What it writes holds only pixels, in the
// chunks IHDR, PLTE, tRNS, acTL, fcTL, IDAT, fdAT and IEND: a browser's screenshot goes in, and no metadata comes out. It
// reads what it writes and what a browser's screenshot is, 8 bits a channel and not interlaced, and refuses anything else.
import { crc32, deflateSync, inflateSync } from 'node:zlib';

const SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const CHANNELS = { 2: 3, 3: 1, 6: 4 };

function chunk(name, data = Buffer.alloc(0)) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(name, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
const squeeze = raw => deflateSync(raw, { level: 9, memLevel: 9 });
const u32 = (...values) => { const b = Buffer.alloc(values.length * 4); values.forEach((v, i) => b.writeUInt32BE(v, i * 4)); return b; };

// ---------- reading ----------

function unfilter(raw, width, height, channels) {
  const stride = width * channels, out = Buffer.alloc(stride * height);
  if (raw.length !== (stride + 1) * height) throw new Error(`a frame of ${width} x ${height} inflates to ${raw.length} bytes`);
  for (let y = 0; y < height; y++) {
    const type = raw[y * (stride + 1)], row = y * (stride + 1) + 1, to = y * stride;
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? out[to + x - channels] : 0, up = y ? out[to + x - stride] : 0, corner = y && x >= channels ? out[to + x - stride - channels] : 0;
      let add = 0;
      if (type === 1) add = left;
      else if (type === 2) add = up;
      else if (type === 3) add = (left + up) >> 1;
      else if (type === 4) {
        const p = left + up - corner, a = Math.abs(p - left), b = Math.abs(p - up), c = Math.abs(p - corner);
        add = a <= b && a <= c ? left : b <= c ? up : corner;
      } else if (type !== 0) throw new Error(`a row has filter ${type}`);
      out[to + x] = (raw[row + x] + add) & 255;
    }
  }
  return out;
}

function toRgba(pixels, width, height, type, palette, alpha) {
  const out = Buffer.alloc(width * height * 4);
  for (let i = 0, n = width * height; i < n; i++) {
    if (type === 3) { const at = pixels[i]; out[i * 4] = palette[at * 3]; out[i * 4 + 1] = palette[at * 3 + 1]; out[i * 4 + 2] = palette[at * 3 + 2]; out[i * 4 + 3] = at < alpha.length ? alpha[at] : 255; }
    else if (type === 2) { out[i * 4] = pixels[i * 3]; out[i * 4 + 1] = pixels[i * 3 + 1]; out[i * 4 + 2] = pixels[i * 3 + 2]; out[i * 4 + 3] = 255; }
    else pixels.copy(out, i * 4, i * 4, i * 4 + 4);
  }
  return out;
}

/** A PNG's frames, each whole as a viewer shows it: `rgba`, 4 bytes a pixel, and how many milliseconds it shows. */
export function readPng(buf) {
  if (!buf.subarray(0, 8).equals(SIGNATURE)) throw new Error('not a PNG');
  let width = 0, height = 0, type = 0, palette = Buffer.alloc(0), alpha = Buffer.alloc(0), current = null;
  const parts = [];
  for (let at = 8; at < buf.length;) {
    const len = buf.readUInt32BE(at), name = buf.toString('latin1', at + 4, at + 8), data = buf.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (name === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4); type = data[9];
      if (data[8] !== 8 || !CHANNELS[type] || data[12]) throw new Error(`can't read a PNG of ${data[8]} bits, colour type ${type}, interlace ${data[12]}`);
    } else if (name === 'PLTE') palette = data;
    else if (name === 'tRNS') alpha = data;
    else if (name === 'fcTL') parts.push(current = { x: data.readUInt32BE(12), y: data.readUInt32BE(16), w: data.readUInt32BE(4), h: data.readUInt32BE(8), delay: (data.readUInt16BE(20) * 1000) / (data.readUInt16BE(22) || 100), dispose: data[24], blend: data[25], data: [] });
    else if (name === 'IDAT') { if (!current) parts.push(current = { x: 0, y: 0, w: width, h: height, delay: 0, dispose: 0, blend: 0, data: [] }); current.data.push(data); }
    else if (name === 'fdAT') current.data.push(data.subarray(4));
  }
  const canvas = Buffer.alloc(width * height * 4);
  return {
    width, height,
    frames: parts.map(p => {
      if (p.dispose) throw new Error(`can't read a frame with dispose ${p.dispose}`);
      const rgba = toRgba(unfilter(inflateSync(Buffer.concat(p.data)), p.w, p.h, CHANNELS[type]), p.w, p.h, type, palette, alpha);
      for (let y = 0; y < p.h; y++) for (let x = 0; x < p.w; x++) {
        const from = (y * p.w + x) * 4, to = ((y + p.y) * width + x + p.x) * 4, a = rgba[from + 3];
        if (p.blend === 0 || a === 255) rgba.copy(canvas, to, from, from + 4);
        else if (a) {
          const under = canvas[to + 3] * (255 - a) / 255, all = a + under;
          for (let c = 0; c < 3; c++) canvas[to + c] = Math.round((rgba[from + c] * a + canvas[to + c] * under) / all);
          canvas[to + 3] = Math.round(all);
        }
      }
      return { rgba: Buffer.from(canvas), delay: p.delay };
    }),
  };
}

// ---------- colours ----------

const pack = (b, i) => (b[i + 3] ? ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0 : 0);
const unpack = c => [c >>> 24, (c >>> 16) & 255, (c >>> 8) & 255, c & 255];
/** How much a difference shows in each of red, green, blue and alpha. */
const WEIGHT = [3, 4, 2, 3];
const closeness = (p, q) => WEIGHT.reduce((sum, w, k) => sum + w * (p[k] - q[k]) ** 2, 0);

/**
 * At most `max` colours for these: each one where there are few enough, else boxes of colours, always cutting the box
 * with the most error where that lowers it most, so a small bright thing keeps its colours beside a large dark one.
 */
function paletteOf(counts, max) {
  const all = [...counts].map(([c, n]) => ({ v: unpack(c), n }));
  if (all.length <= max) return all.map(c => c.v);
  const box = list => {
    let n = 0;
    const sum = [0, 0, 0, 0], squares = [0, 0, 0, 0];
    for (const c of list) { n += c.n; for (let k = 0; k < 4; k++) { sum[k] += c.v[k] * c.n; squares[k] += c.v[k] * c.v[k] * c.n; } }
    const errors = WEIGHT.map((w, k) => w * (squares[k] - (sum[k] * sum[k]) / n));
    return { list, n, sum, errors, error: list.length > 1 ? errors.reduce((a, b) => a + b, 0) : -1 };
  };
  const boxes = [box(all)];
  while (boxes.length < max) {
    let at = 0;
    boxes.forEach((b, i) => { if (b.error > boxes[at].error) at = i; });
    const b = boxes[at];
    if (b.error <= 0) break;
    const k = b.errors.indexOf(Math.max(...b.errors));
    b.list.sort((p, q) => p.v[k] - q.v[k]);
    let cut = 1, best = -1, n = 0, sum = 0;
    for (let i = 0; i < b.list.length - 1; i++) {
      n += b.list[i].n; sum += b.list[i].v[k] * b.list[i].n;
      const gain = (sum * sum) / n + (b.sum[k] - sum) ** 2 / (b.n - n);
      if (gain > best) { best = gain; cut = i + 1; }
    }
    boxes.splice(at, 1, box(b.list.slice(0, cut)), box(b.list.slice(cut)));
  }
  return boxes.map(({ sum, n }) => sum.map(x => Math.round(x / n)));
}

// ---------- writing ----------

/** A row's bytes with the filter that leaves the smallest numbers, which compress best. */
function filtered(row, up, channels) {
  let best = null, least = Infinity;
  for (let type = 0; type < 5; type++) {
    const out = Buffer.alloc(row.length + 1);
    out[0] = type;
    let sum = 0;
    for (let x = 0; x < row.length; x++) {
      const left = x >= channels ? row[x - channels] : 0, above = up ? up[x] : 0, corner = up && x >= channels ? up[x - channels] : 0;
      let guess = 0;
      if (type === 1) guess = left;
      else if (type === 2) guess = above;
      else if (type === 3) guess = (left + above) >> 1;
      else if (type === 4) { const p = left + above - corner, a = Math.abs(p - left), b = Math.abs(p - above), c = Math.abs(p - corner); guess = a <= b && a <= c ? left : b <= c ? above : corner; }
      const v = (row[x] - guess) & 255;
      out[x + 1] = v;
      sum += v < 128 ? v : 256 - v;
    }
    if (sum < least) { least = sum; best = out; }
  }
  return best;
}

/**
 * A PNG of `frames` ({ rgba, delay in ms }), looping for ever when there are several: every pixel as it is with
 * `truecolor`, else 256 colours at most. A frame like the one before it adds to that one's time, and any other holds only
 * what changed: the smallest box round its changes, and in an image with no see-through pixel, nothing for what stayed,
 * which compresses to next to nothing.
 */
export function writePng({ width, height, frames, truecolor = false, colors = 256 }) {
  const total = width * height;
  const opaque = frames.every(f => { for (let i = 3; i < f.rgba.length; i += 4) if (f.rgba[i] !== 255) return false; return true; });
  const clear = opaque && frames.length > 1;
  const channels = truecolor ? 4 : 1;
    let images = frames.map(f => f.rgba);
  const parts = [SIGNATURE, chunk('IHDR', Buffer.concat([u32(width, height), Buffer.from([8, truecolor ? 6 : 3, 0, 0, 0])]))];
  if (!truecolor) {
    const counts = new Map();
    frames.forEach((f, n) => {
      const before = frames[n - 1]?.rgba;
      for (let i = 0; i < total; i++) {
        const at = i * 4;
        if (before && before.readUInt32LE(at) === f.rgba.readUInt32LE(at)) continue;
        const c = pack(f.rgba, at);
        counts.set(c, (counts.get(c) ?? 0) + 1);
      }
    });
    const palette = paletteOf(counts, clear ? colors - 1 : colors).sort((p, q) => p[3] - q[3]);
    if (clear) palette.unshift([0, 0, 0, 0]);
    const near = new Map();
    const indexOf = c => {
      let best = near.get(c);
      if (best !== undefined) return best;
      const v = unpack(c);
      let least = Infinity;
      for (let i = clear ? 1 : 0; i < palette.length; i++) { const d = closeness(v, palette[i]); if (d < least) { least = d; best = i; } }
      near.set(c, best);
      return best;
    };
    images = frames.map(f => { const out = Buffer.alloc(total); for (let i = 0; i < total; i++) out[i] = indexOf(pack(f.rgba, i * 4)); return out; });
    parts.push(chunk('PLTE', Buffer.from(palette.flatMap(p => p.slice(0, 3)))));
    const lastClear = palette.findLastIndex(p => p[3] < 255);
    if (lastClear >= 0) parts.push(chunk('tRNS', Buffer.from(palette.slice(0, lastClear + 1).map(p => p[3]))));
  }

  const shown = [];
  images.forEach((pixels, n) => {
    const last = shown.at(-1);
    if (last && pixels.equals(last.pixels)) last.delay += frames[n].delay;
    else shown.push({ pixels, delay: frames[n].delay });
  });
  const animated = shown.length > 1;
  if (animated) parts.push(chunk('acTL', u32(shown.length, 0)));
  const differs = (a, b, at) => { for (let c = 0; c < channels; c++) if (a[at + c] !== b[at + c]) return true; return false; };
  let sequence = 0;
  shown.forEach(({ pixels, delay }, n) => {
    const before = shown[n - 1]?.pixels;
    let x0 = 0, y0 = 0, x1 = width - 1, y1 = height - 1;
    if (before) {
      x0 = width; y0 = height; x1 = -1; y1 = -1;
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (differs(pixels, before, (y * width + x) * channels)) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    }
    const w = x1 - x0 + 1, h = y1 - y0 + 1, stride = w * channels, rows = [];
    let up = null;
    for (let y = 0; y < h; y++) {
      const row = Buffer.alloc(stride);
      for (let x = 0; x < w; x++) {
        const at = ((y + y0) * width + x + x0) * channels;
        // what stayed is nothing: the frame before it shows through
        if (!(clear && before) || differs(pixels, before, at)) pixels.copy(row, x * channels, at, at + channels);
      }
      rows.push(truecolor ? filtered(row, up, channels) : Buffer.concat([Buffer.from([0]), row]));
      up = row;
    }
    const raw = Buffer.concat(rows);
    if (animated) {
      const control = Buffer.alloc(26);
      control.writeUInt32BE(sequence++, 0);
      control.writeUInt32BE(w, 4); control.writeUInt32BE(h, 8); control.writeUInt32BE(x0, 12); control.writeUInt32BE(y0, 16);
      control.writeUInt16BE(Math.round(delay / 10), 20); control.writeUInt16BE(100, 22);
      control[24] = 0; control[25] = clear && before ? 1 : 0;
      parts.push(chunk('fcTL', control));
    }
    if (!n) parts.push(chunk('IDAT', squeeze(raw)));
    else parts.push(chunk('fdAT', Buffer.concat([u32(sequence++), squeeze(raw)])));
  });
  parts.push(chunk('IEND'));
  return Buffer.concat(parts);
}

/** One frame as a plain PNG with every pixel as it is, for reading by eye. */
export function plainPng({ width, height, rgba }) {
  const stride = width * 4, raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  return Buffer.concat([SIGNATURE, chunk('IHDR', Buffer.concat([u32(width, height), Buffer.from([8, 6, 0, 0, 0])])), chunk('IDAT', squeeze(raw)), chunk('IEND')]);
}
