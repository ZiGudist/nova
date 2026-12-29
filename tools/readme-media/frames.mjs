// Writes each frame of an animated PNG as a plain PNG, f000.png and on, because a viewer that reads a PNG as one image
// shows only its first frame: this is how a reader checks the frames that follow.
//   node tools/readme-media/frames.mjs docs/media/demo.png <folder>
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { plainPng, readPng } from './png.mjs';

const [from, to] = process.argv.slice(2);
if (!from || !to) { console.error('Usage: node tools/readme-media/frames.mjs <animated.png> <folder>'); process.exit(1); }
const { width, height, frames } = readPng(readFileSync(from));
mkdirSync(to, { recursive: true });
frames.forEach((f, i) => writeFileSync(join(to, `f${String(i).padStart(3, '0')}.png`), plainPng({ width, height, rgba: f.rgba })));
console.log(`${frames.length} ${frames.length === 1 ? 'frame' : 'frames'} of ${width} x ${height} in ${to}, ${Math.round(frames.reduce((sum, f) => sum + f.delay, 0)) / 1000} s in all.`);
