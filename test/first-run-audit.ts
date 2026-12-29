// Loaded into a real Nova with --import, by test/first-run.test.ts: writes one line to NOVA_AUDIT_LOG for each path Nova's own
// process writes through node:fs, in any of its forms, and for each program it starts, with the HOME and TMPDIR that program
// gets. It changes nothing: each call goes on as it was made. node:sqlite is out of its reach, since node:module can't rebind a
// node:-only module's exports: the test finds the database itself, in the temp folder.
import { syncBuiltinESMExports } from 'node:module';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { resolve } from 'node:path';

// a file held open, since appendFileSync comes down to the writeFileSync wrapped below
const log = fs.openSync(process.env.NOVA_AUDIT_LOG!, 'a');
const note = (entry: Record<string, unknown>) => fs.writeSync(log, JSON.stringify(entry) + '\n');
const wrote = (op: string, path: unknown) => { if (typeof path === 'string' || path instanceof URL || Buffer.isBuffer(path)) note({ op, path: resolve(path instanceof URL ? path.pathname : String(path)) }); };

/** What writes, as the position of each path it writes. */
const WRITES: Record<string, number[]> = {
  appendFile: [0], chmod: [0], copyFile: [1], cp: [1], link: [1], lchmod: [0], lchown: [0], chown: [0], lutimes: [0], mkdir: [0], mkdtemp: [0], rename: [0, 1],
  rm: [0], rmdir: [0], symlink: [1], truncate: [0], unlink: [0], utimes: [0], writeFile: [0],
};
/** Whether a mode given to open writes: its flags in letters, or in bits. */
const writing = (flags: unknown) => (typeof flags === 'number' ? (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT)) !== 0 : typeof flags === 'string' && /[wa+]/.test(flags));

function wrap(host: any, name: string, op: string, positions: number[]) {
  const real = host[name];
  if (typeof real !== 'function') return;
  host[name] = function (...args: unknown[]) {
    for (const i of positions) wrote(op, args[i]);
    return real.apply(this, args);
  };
}
for (const [name, positions] of Object.entries(WRITES)) {
  wrap(fs, name, name, positions);
  wrap(fs, `${name}Sync`, name, positions);
  wrap(fs.promises, name, name, positions);
}
for (const host of [fs, fs.promises]) for (const name of host === fs ? ['open', 'openSync'] : ['open']) {
  const real = (host as any)[name];
  (host as any)[name] = function (path: unknown, flags: unknown, ...rest: unknown[]) {
    if (writing(flags)) wrote('open', path);
    return real.call(this, path, flags, ...rest);
  };
}
const stream = fs.createWriteStream;
fs.createWriteStream = function (this: unknown, path: any, opts?: any) { wrote('stream', path); return stream.call(this as typeof fs, path, opts); } as typeof fs.createWriteStream;

// exec and execFile come down to spawn in their own module, spawnSync and its siblings don't
for (const name of ['spawn', 'spawnSync', 'execFileSync', 'execSync', 'exec', 'execFile'] as const) {
  const real = childProcess[name] as (...a: any[]) => unknown;
  (childProcess as any)[name] = function (file: string, ...rest: any[]) {
    const opts = rest.find(r => r && typeof r === 'object' && !Array.isArray(r)) ?? {};
    const env = opts.env ?? process.env;
    note({ op: 'start', how: name, file, args: rest.find(Array.isArray) ?? [], cwd: opts.cwd ? String(opts.cwd) : process.cwd(), home: env.HOME, tmp: env.TMPDIR });
    return real.call(this, file, ...rest);
  };
}
syncBuiltinESMExports();
