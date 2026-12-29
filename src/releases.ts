// Nova's own releases: copies of its code in ~/.nova/releases, each built from exactly the commit GitHub reports for
// main, with GitHub's tarball of that commit as the only source. No git runs in any checkout for them. The install, the
// typecheck and the trial start use tools from the system's and Homebrew's folders and caches of Nova's own, none of
// which an agent's sandbox may write. Nova.app starts ~/.nova/releases/current, a link swapped in one rename to the
// release in use; releases.json is Nova's record of the kept releases and of a fresh switch (`pending`), which the Mac
// app reads to go back from a release that keeps stopping.
import { spawn } from 'node:child_process';
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { GH_PATH } from './github.ts';
import { trustedActor } from './pulls.ts';

/** Where a Nova's releases come from when it has no project of its own: one named `nova` with a `repo` goes first (src/selfupdate.ts). */
export const DEFAULT_REPO = 'ZiGudist/nova';
export const SHA = /^[0-9a-f]{40}$/;
/** How many releases are kept besides the running one, for rollback. */
export const KEEP = 3;
/** A switch counts as fresh this long: the Mac app goes back from a release that keeps stopping within it. */
export const PENDING_MS = 10 * 60_000;
/** A new release that has been up this long has held: Nova says it updated, and the switch is no longer pending. */
export const SETTLE_MS = 2 * 60_000;
/**
 * The PATH of every tool an update runs: the system's folders and Homebrew's, none of which an agent writes. Never the
 * user folders toolPath() adds (~/.local/bin, ~/Library/pnpm, ~/.cargo/bin), which agents' shells write in.
 */
export const BUILD_PATH = GH_PATH;
/** The steps of a build, in order, as the panel and a failure's line name them. */
export const STEPS = ['download', 'unpack', 'install', 'typecheck', 'trial start'] as const;
export type Step = (typeof STEPS)[number];

export const releasesDir = (home: string) => join(home, 'releases');
export const releaseDir = (home: string, sha: string) => join(releasesDir(home), sha);
/** The private folders the build's tools keep their caches and temp files in: npm's, node-gyp's headers, TMPDIR. */
export const buildCache = (home: string) => join(releasesDir(home), '.cache');
/** Where the Mac app says it went back from a release, for Nova to tell the owner at its next start. */
export const markerPath = (home: string) => join(releasesDir(home), 'rolled-back.json');
const recordPath = (home: string) => join(releasesDir(home), 'releases.json');
const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 7) : 'your checkout');

export interface ReleaseEntry {
  sha: string;
  /** When Nova finished building it. */
  builtAt: number;
  /** The commit Nova ran when it built this one; null when that was a checkout it couldn't read. */
  from: string | null;
  /** The pull requests that came in since `from`, with their titles. */
  prs: { number: number; title: string }[];
  /** Its Mac app changed since `from`: the owner rebuilds it with mac/build.sh --install. */
  mac: boolean;
  /** Its package-lock.json differs from the one Nova ran when it built this (npm ci installed it). */
  deps: boolean;
  /** The database format its code knows (db.ts DB_FORMAT): it isn't started on a database of a higher one. */
  dbFormat: number;
  /** It kept stopping after a switch, and the Mac app went back from it. */
  bad?: { at: number; why: string };
}

export interface Pending {
  sha: string;
  /** The commit Nova ran before: a release's, or its checkout's as read from .git's files; null when unknown. */
  from: string | null;
  switchedAt: number;
  kind: 'update' | 'rollback';
  /** Who asked: the owner (ownerName()), "<name>, on iPhone," from a phone, or Nova itself after a merge. */
  by: string;
  /** The first switch only: the role choices it carried over from the checkout's role cards, in words. */
  carried?: string[];
  /** The first switch only: where it copied the live config to, when it did. */
  config?: string | null;
}

export interface ReleaseRecord {
  releases: ReleaseEntry[];
  /** The release Nova ran before the latest switch; null after the first switch, from a checkout. */
  previous: string | null;
  pending: Pending | null;
  /** The database's format, as the newest Nova that opened it knows it. */
  dbFormat?: number;
}

/** What the Mac app writes when it went back from a release: Nova says so in one line at its next start. */
export interface RolledBack { from: string | null; to: string | null; at: number; by: 'app' | 'menu'; why?: string; log?: string }

const isDir = (p: string) => { try { const s = lstatSync(p); return s.isDirectory() && !s.isSymbolicLink(); } catch { return false; } };
const real = (p: string) => { try { return realpathSync(p); } catch { return p.replace(/\/+$/, ''); } };

/** Writes a file whole or not at all: a temp file beside it, renamed over it. */
export function writeAtomic(path: string, text: string, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${Date.now()}.tmp`);
  writeFileSync(tmp, text, { mode, flag: 'wx' });
  renameSync(tmp, path);
}

/** Nova's record of its releases; an empty one when there is none yet, or it can't be read. */
export function readRecord(home: string): ReleaseRecord {
  let raw: any = null;
  try { raw = JSON.parse(readFileSync(recordPath(home), 'utf8')); } catch { /* none yet */ }
  const releases: ReleaseEntry[] = Array.isArray(raw?.releases) ? raw.releases.filter((r: any) => r && typeof r.sha === 'string' && SHA.test(r.sha)) : [];
  const pending = raw?.pending && typeof raw.pending.sha === 'string' && SHA.test(raw.pending.sha) ? raw.pending as Pending : null;
  return { releases, previous: typeof raw?.previous === 'string' && SHA.test(raw.previous) ? raw.previous : null, pending, ...(Number.isInteger(raw?.dbFormat) ? { dbFormat: raw.dbFormat } : {}) };
}
export function writeRecord(home: string, r: ReleaseRecord) { writeAtomic(recordPath(home), JSON.stringify(r, null, 2) + '\n'); }

/** The release `current` names, when it is a link to a release folder that is there. */
export function currentTarget(home: string): string | null {
  const link = join(releasesDir(home), 'current');
  try {
    if (!lstatSync(link).isSymbolicLink()) return null;
    const to = readlinkSync(link);
    return SHA.test(to) && isDir(releaseDir(home, to)) ? to : null;
  } catch { return null; }
}

/** Points `current` at a release, in one rename, so Nova.app never sees it half made; null takes it away (the checkout again). */
export function pointCurrent(home: string, sha: string | null) {
  const dir = releasesDir(home), link = join(dir, 'current');
  if (sha === null) { try { if (lstatSync(link).isSymbolicLink()) unlinkSync(link); } catch { /* none */ } return; }
  if (!SHA.test(sha) || !isDir(releaseDir(home, sha))) throw new Error(`there is no release ${short(sha)} to switch to`);
  // a relative link: the release folder beside it, wherever ~/.nova is
  const tmp = join(dir, `.current-${process.pid}-${Date.now()}`);
  rmSync(tmp, { force: true });
  symlinkSync(sha, tmp);
  renameSync(tmp, link);
}

/** The release a code folder is, when it is one of this home's releases; null for a checkout. */
export function releaseOf(root: string, home: string): string | null {
  const here = real(root), name = basename(here);
  return SHA.test(name) && dirname(here) === real(releasesDir(home)) ? name : null;
}

/**
 * The commit a checkout has checked out, read from its .git files without running git: for what Nova says it ran
 * before its first release, never for what it builds. Null when it can't tell.
 */
export function checkoutHead(root: string): string | null {
  const git = join(root, '.git');
  if (!isDir(git)) return null;
  try {
    const head = readFileSync(join(git, 'HEAD'), 'utf8').trim();
    if (SHA.test(head)) return head;
    const ref = /^ref: (refs\/heads\/[^\s]+)$/.exec(head)?.[1];
    if (!ref || ref.split('/').includes('..')) return null;
    const loose = (() => { try { return readFileSync(join(git, ref), 'utf8').trim(); } catch { return ''; } })();
    if (SHA.test(loose)) return loose;
    const packed = readFileSync(join(git, 'packed-refs'), 'utf8').split('\n').map(l => l.split(' ')).find(([, r]) => r === ref)?.[0];
    return packed && SHA.test(packed) ? packed : null;
  } catch { return null; }
}

// ---------- GitHub's tarball, read before anything of it is written ----------

export interface TarEntry { path: string; type: 'file' | 'dir' | 'symlink' | 'hardlink' | 'other'; link: string; size: number }

const cstr = (b: Buffer) => { const z = b.indexOf(0); return (z < 0 ? b : b.subarray(0, z)).toString('utf8'); };
/** A tar header's number: octal digits, or base-256 when its first byte has the high bit set. */
function tarNumber(b: Buffer): number {
  if (b[0] & 0x80) { let n = b[0] & 0x7f; for (let i = 1; i < b.length; i++) n = n * 256 + b[i]; return n; }
  const s = cstr(b).trim();
  if (!s) return 0;
  if (!/^[0-7]+$/.test(s)) throw new Error('a tar header has a number that is not one');
  return parseInt(s, 8);
}
/** A pax header's records: "<length> <key>=<value>\n", one after another. */
function paxRecords(b: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < b.length) {
    const sp = b.indexOf(0x20, i);
    if (sp < 0) break;
    const len = Number(b.subarray(i, sp).toString('ascii'));
    if (!Number.isInteger(len) || len <= sp - i || i + len > b.length) throw new Error('a pax header is malformed');
    const rec = b.subarray(sp + 1, i + len - 1).toString('utf8'), eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}

/**
 * The entries of a gzipped tarball as its headers say, pax and GNU long names included, and its pax global comment,
 * where GitHub writes the commit the tarball is of. Throws on anything malformed, or past `maxBytes` unpacked.
 */
export function tarEntries(gz: Buffer, maxBytes = 1024 * 1024 * 1024): { entries: TarEntry[]; comment: string | null } {
  const buf = gunzipSync(gz, { maxOutputLength: maxBytes });
  const entries: TarEntry[] = [];
  let comment: string | null = null, pax: Record<string, string> = {}, longName: string | null = null, longLink: string | null = null;
  let off = 0;
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every(b => b === 0)) break;
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
    if (sum !== tarNumber(h.subarray(148, 156))) throw new Error('a tar header fails its checksum');
    const size = tarNumber(h.subarray(124, 136)), flag = h[156] ? String.fromCharCode(h[156]) : '0';
    if (off + 512 + size > buf.length) throw new Error('the tarball is cut short');
    const body = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (flag === 'g') { const kv = paxRecords(body); if (kv.comment !== undefined) comment = kv.comment; continue; }
    if (flag === 'x') { pax = paxRecords(body); continue; }
    if (flag === 'L') { longName = cstr(body); continue; }
    if (flag === 'K') { longLink = cstr(body); continue; }
    const ustar = h.subarray(257, 262).toString('ascii') === 'ustar', prefix = ustar ? cstr(h.subarray(345, 500)) : '';
    const name = cstr(h.subarray(0, 100));
    const path = pax.path ?? longName ?? (prefix ? `${prefix}/${name}` : name);
    const link = pax.linkpath ?? longLink ?? cstr(h.subarray(157, 257));
    pax = {}; longName = longLink = null;
    const type = flag === '0' || flag === '7' ? 'file' : flag === '5' ? 'dir' : flag === '2' ? 'symlink' : flag === '1' ? 'hardlink' : 'other';
    entries.push({ path, type, link, size });
    if (entries.length > 200_000) throw new Error('the tarball has too many entries');
  }
  return { entries, comment };
}

const shown = (p: string) => JSON.stringify(p.length > 120 ? `${p.slice(0, 117)}…` : p);

/**
 * Why a tarball can't become a release, or null when it can: it must be of exactly `sha` when it says which commit it
 * is, hold everything in one top folder (GitHub's, which the unpack strips), and have no absolute path, no `..`, no
 * device or pipe, no hard link, and no link that leads anywhere but down from where it is (an absolute target or any
 * `..` could reach outside the release, through other links too).
 */
export function tarRefusal(t: { entries: TarEntry[]; comment: string | null }, sha: string): string | null {
  if (t.comment !== null && t.comment.trim() !== sha) return `the tarball is of another commit (${shown(t.comment.trim().slice(0, 40))}), not ${sha.slice(0, 7)}`;
  if (!t.entries.length) return 'the tarball is empty';
  const top = t.entries[0].path.split('/')[0];
  if (!top || top === '.' || top === '..') return `the tarball's first entry ${shown(t.entries[0].path)} has no top folder`;
  for (const e of t.entries) {
    const p = e.path;
    if (p.startsWith('/')) return `${shown(p)} is an absolute path`;
    const parts = p.replace(/\/+$/, '').split('/');
    if (parts.includes('..')) return `${shown(p)} climbs out with ..`;
    if (parts.some(x => x === '' || x === '.')) return `${shown(p)} is not a plain path`;
    if (parts[0] !== top) return `${shown(p)} is outside the tarball's top folder`;
    if (parts.length === 1 && e.type !== 'dir') return `${shown(p)} would be the release itself`;
    if (e.type === 'other') return `${shown(p)} is a device, a pipe or another special file`;
    if (e.type === 'hardlink') return `${shown(p)} is a hard link`;
    if (e.type === 'symlink') {
      const to = e.link;
      if (!to) return `${shown(p)} is a link to nothing`;
      if (to.startsWith('/')) return `${shown(p)} links to an absolute path`;
      if (to.split('/').includes('..')) return `${shown(p)} links outside its folder with ..`;
    }
  }
  return null;
}

/** After the unpack: every link in the release still leads only down from where it is, and nothing special is there. */
export function treeRefusal(dir: string): string | null {
  const walk = (d: string, rel: string): string | null => {
    for (const name of readdirSync(d)) {
      const p = join(d, name), r = rel ? `${rel}/${name}` : name, st = lstatSync(p);
      if (st.isSymbolicLink()) {
        const to = readlinkSync(p);
        if (to.startsWith('/') || to.split('/').includes('..')) return `${shown(r)} links outside its folder`;
      } else if (st.isDirectory()) { const why = walk(p, r); if (why) return why; }
      else if (!st.isFile()) return `${shown(r)} is a device, a pipe or another special file`;
    }
    return null;
  };
  return walk(dir, '');
}

// ---------- the tools a build runs ----------

export interface ToolCall {
  /** An absolute path, or `gh`, found on BUILD_PATH. */
  file: string; args: string[]; cwd: string; env: Record<string, string>; timeoutMs: number;
  /** A file its output goes to, byte for byte (GitHub's tarball), instead of being read as text. */
  stdoutTo?: string;
}
export interface ToolResult { code: number | null; stdout: string; stderr: string; timedOut: boolean }
/** Runs one of a build's tools; tests replace it. */
export type Tools = (c: ToolCall) => Promise<ToolResult>;

const KEPT_OUTPUT = 200_000;
/** The process groups a build has running now, its tools' and its trial start's: each in a group of its own. */
const live = new Set<number>();
/** Stops whatever a build has running, as Nova shuts down: nothing of a build or a trial start outlives the Nova that started it. */
export function stopTools() {
  for (const pid of live) { try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ } }
  live.clear();
}

/** A tool started without a shell, in a process group of its own that a timeout stops whole. */
export const runTool: Tools = c => new Promise(resolve => {
  let out: number | null = null;
  try { if (c.stdoutTo) out = openSync(c.stdoutTo, 'w', 0o600); } catch (e) { return resolve({ code: -1, stdout: '', stderr: String(e), timedOut: false }); }
  const child = spawn(c.file, c.args, { cwd: c.cwd, env: c.env, detached: true, stdio: ['ignore', out ?? 'pipe', 'pipe'] });
  if (child.pid) live.add(child.pid);
  let stdout = '', stderr = '', timedOut = false;
  child.stdout?.on('data', d => { if (stdout.length < KEPT_OUTPUT) stdout += d; });
  child.stderr?.on('data', d => { if (stderr.length < KEPT_OUTPUT) stderr += d; });
  const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ } }, c.timeoutMs);
  const done = (code: number | null, err = '') => { clearTimeout(timer); if (child.pid) live.delete(child.pid); if (out !== null) { try { closeSync(out); } catch { /* closed */ } out = null; } resolve({ code, stdout, stderr: stderr + err, timedOut }); };
  child.on('error', e => done(-1, String(e)));
  child.on('close', code => done(code));
});

/**
 * The environment of the install and the typecheck: BUILD_PATH, and npm's cache, node-gyp's headers, TMPDIR and the XDG
 * cache in Nova's own folder. Never ~/.npm, ~/Library/Caches/node-gyp, ~/.cache, /private/tmp or the user temp folders,
 * which agents' sandboxes may write: node-pty would compile against what an agent left there. Nothing else of Nova's
 * environment comes along (no keys, no NODE_OPTIONS, no npm_config_* of its own).
 */
export function buildEnv(home: string): Record<string, string> {
  const own = buildCache(home);
  const env: Record<string, string> = {};
  for (const k of ['USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ']) if (process.env[k]) env[k] = process.env[k]!;
  return {
    ...env, HOME: homedir(), PATH: BUILD_PATH, TMPDIR: join(own, 'tmp'),
    npm_config_cache: join(own, 'npm'), npm_config_devdir: join(own, 'node-gyp'),
    npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false',
    XDG_CACHE_HOME: join(own, 'xdg'), PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1', NO_UPDATE_NOTIFIER: '1',
    // xcrun keeps its tool lookups in the user temp folder, whatever TMPDIR says: a compile looks each tool up afresh
    xcrun_nocache: '1',
  };
}

/** npm's own script, beside the node Nova runs on or Homebrew's: run with that node, by absolute path. */
export function npmCli(): string {
  for (const c of [join(dirname(process.execPath), 'npm'), '/opt/homebrew/bin/npm', '/usr/local/bin/npm']) {
    try { const p = realpathSync(c); if (p.endsWith('/npm-cli.js')) return p; } catch { /* not there */ }
  }
  throw new Error("Nova can't find npm beside its node or in Homebrew");
}

export class StepFailed extends Error {
  step: Step;
  constructor(step: Step, message: string) { super(message); this.step = step; }
}
/** The last lines of a tool's output, on one line, for a failure's chat line. */
export const tailLine = (s: string, n = 300) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > n ? `…${t.slice(-n)}` : t; };
const failed = (step: Step, r: ToolResult) => new StepFailed(step, r.timedOut ? 'it ran out of time' : tailLine(`${r.stderr}\n${r.stdout}`) || `it exited with ${r.code}`);

export interface BuildOptions {
  home: string; sha: string; repo: string;
  /** The code folder Nova runs from: a release, or the checkout before the first one. Its lockfile and packages may be cloned. */
  running: string;
  tools: Tools;
  /** How gh runs: Nova's own folder and hardened environment (github.ts ghEnv). */
  gh: { cwd: string; env: Record<string, string> };
  /** The trial start of the new release; tests replace it. */
  trial: (dir: string) => Promise<void>;
  onStep?: (s: Step) => void;
}

/**
 * Builds release `sha` in ~/.nova/releases/.building-<sha> and renames it to <sha> once it is whole: GitHub's tarball of
 * exactly that commit, its packages (cloned from the running code when its package-lock.json is the same, byte for
 * byte, else npm ci), a typecheck and a trial start. Any failure removes what it made and throws StepFailed.
 */
export async function buildRelease(o: BuildOptions): Promise<{ dir: string; cloned: boolean; dbFormat: number }> {
  if (!SHA.test(o.sha)) throw new StepFailed('download', `${o.sha} is not a commit`);
  // two builds of one commit would share its folder and its download, each removing the other's files: one at a time
  const key = `${o.home}\0${o.sha}`;
  if (underway.has(key)) throw new StepFailed('download', `a build of ${o.sha.slice(0, 7)} is under way already`);
  underway.add(key);
  try { return await buildOnce(o); } finally { underway.delete(key); }
}
/** The builds under way, by home and commit. */
const underway = new Set<string>();
/** Whether a build is under way for this home: its folders are left alone. */
export const building = (home: string) => [...underway].some(k => k.startsWith(`${home}\0`));

async function buildOnce(o: BuildOptions): Promise<{ dir: string; cloned: boolean; dbFormat: number }> {
  const dir = releasesDir(o.home), half = join(dir, `.building-${o.sha}`), tarball = join(dir, `.download-${o.sha}.tar.gz`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const clean = () => { rmSync(half, { recursive: true, force: true }); rmSync(tarball, { force: true }); };
  clean();
  const step = (s: Step) => { o.onStep?.(s); return s; };
  let at: Step = step('download');
  try {
    const got = await o.tools({ file: 'gh', args: ['api', `repos/${o.repo}/tarball/${o.sha}`], cwd: o.gh.cwd, env: o.gh.env, timeoutMs: 10 * 60_000, stdoutTo: tarball });
    if (got.code !== 0) throw failed(at, got);
    at = step('unpack');
    let listed: ReturnType<typeof tarEntries>;
    try { listed = tarEntries(readFileSync(tarball)); } catch (e) { throw new StepFailed(at, `the tarball can't be read: ${(e as Error).message}`); }
    const why = tarRefusal(listed, o.sha);
    if (why) throw new StepFailed(at, `Nova refused the tarball: ${why}`);
    mkdirSync(half, { mode: 0o700 });
    const env = buildEnv(o.home);
    for (const d of ['npm', 'node-gyp', 'tmp', 'xdg']) mkdirSync(join(buildCache(o.home), d), { recursive: true, mode: 0o700 });
    const tar = await o.tools({ file: '/usr/bin/tar', args: ['-xzf', tarball, '-C', half, '--strip-components', '1', '--no-same-owner'], cwd: half, env, timeoutMs: 5 * 60_000 });
    if (tar.code !== 0) throw failed(at, tar);
    const after = treeRefusal(half);
    if (after) throw new StepFailed(at, `Nova refused what the tarball unpacked to: ${after}`);
    if (!existsSync(join(half, 'package.json')) || !existsSync(join(half, 'src', 'main.ts'))) throw new StepFailed(at, "the tarball holds no Nova: there's no package.json or src/main.ts");
    rmSync(tarball, { force: true });

    at = step('install');
    const lock = (root: string) => { try { return readFileSync(join(root, 'package-lock.json')); } catch { return null; } };
    const mine = lock(o.running), theirs = lock(half);
    const cloned = !!mine && !!theirs && mine.equals(theirs) && isDir(join(o.running, 'node_modules'));
    if (cloned) {
      // an APFS clone: no new disk space and no network; a plain copy where the disk can't clone
      let cp = await o.tools({ file: '/bin/cp', args: ['-cRP', join(o.running, 'node_modules'), join(half, 'node_modules')], cwd: half, env, timeoutMs: 10 * 60_000 });
      if (cp.code !== 0) { rmSync(join(half, 'node_modules'), { recursive: true, force: true }); cp = await o.tools({ file: '/bin/cp', args: ['-RP', join(o.running, 'node_modules'), join(half, 'node_modules')], cwd: half, env, timeoutMs: 10 * 60_000 }); }
      if (cp.code !== 0) throw failed(at, cp);
    } else {
      const ci = await o.tools({ file: process.execPath, args: [npmCli(), 'ci', '--no-audit', '--no-fund'], cwd: half, env, timeoutMs: 20 * 60_000 });
      if (ci.code !== 0) throw failed(at, ci);
    }

    at = step('typecheck');
    const tc = await o.tools({ file: process.execPath, args: [npmCli(), 'run', 'typecheck'], cwd: half, env, timeoutMs: 10 * 60_000 });
    if (tc.code !== 0) throw failed(at, tc);

    at = step('trial start');
    try { await o.trial(half); } catch (e) { throw e instanceof StepFailed ? e : new StepFailed(at, tailLine(String((e as Error).message ?? e))); }

    const final = releaseDir(o.home, o.sha);
    rmSync(final, { recursive: true, force: true });
    renameSync(half, final);
    return { dir: final, cloned, dbFormat: dbFormatOf(final) };
  } catch (e) {
    clean();
    throw e instanceof StepFailed ? e : new StepFailed(at, tailLine(String((e as Error).message ?? e)));
  }
}

/** The database format a release's code knows: its db.ts's DB_FORMAT, 1 before there was one. */
export function dbFormatOf(dir: string): number {
  try { return Number(/export const DB_FORMAT = (\d+);/.exec(readFileSync(join(dir, 'src', 'db.ts'), 'utf8'))?.[1] ?? 1); } catch { return 1; }
}

// ---------- the trial start ----------

/** A port on 127.0.0.1 nothing listens on now. */
export function sparePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const a = s.address(); s.close(() => (a && typeof a === 'object' ? resolve(a.port) : reject(new Error('no port')))); });
  });
}

export interface TrialOptions {
  home: string;
  /** The live config, as Nova runs with it: the trial gets a copy with a spare port and no phone listener. */
  config: string;
  timeoutMs?: number;
  /** Called while the trial answers, before it is stopped: tests look at what it touched. */
  whileUp?: (t: { port: number; home: string }) => Promise<void> | void;
}

/**
 * Starts a release's main.ts in trial mode: everything is built, but no harness loop, poller, automation, sign-in
 * check, usage refresh, phone listener or agent starts (main.ts, NOVA_TRIAL). It runs in a throwaway home of its own
 * (HOME and NOVA_HOME), so it never touches ~/.nova, the owner's chat or their logins, with NOVA_NO_AGENTS and a copy of
 * the live config on a spare port with no `phone`. It must answer /api/state on that port; then it is stopped.
 */
export async function trialStart(dir: string, o: TrialOptions): Promise<void> {
  mkdirSync(releasesDir(o.home), { recursive: true, mode: 0o700 });
  const box = mkdtempSync(join(releasesDir(o.home), '.trial-'));
  const home = join(box, 'home'), novaHome = join(home, '.nova'), tmp = join(box, 'tmp');
  for (const d of [novaHome, tmp]) mkdirSync(d, { recursive: true, mode: 0o700 });
  let child: ReturnType<typeof spawn> | null = null, out = '';
  // set once it has exited, by its own hand or a signal: a child killed by a signal keeps a null exitCode
  let exited: number | null | undefined;
  try {
    const raw = JSON.parse(readFileSync(o.config, 'utf8'));
    const port = await sparePort();
    delete raw.phone;
    raw.port = port;
    const config = join(box, 'nova.config.json');
    writeFileSync(config, JSON.stringify(raw, null, 2), { mode: 0o600 });
    const env: Record<string, string> = { HOME: home, NOVA_HOME: novaHome, NOVA_CONFIG: config, NOVA_NO_AGENTS: '1', NOVA_TRIAL: '1', PATH: BUILD_PATH, TMPDIR: tmp };
    for (const k of ['USER', 'LOGNAME', 'LANG', 'TZ']) if (process.env[k]) env[k] = process.env[k]!;
    child = spawn(process.execPath, ['src/main.ts'], { cwd: dir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    if (child.pid) live.add(child.pid);
    child.stdout!.on('data', d => { out = (out + d).slice(-8000); });
    child.stderr!.on('data', d => { out = (out + d).slice(-8000); });
    child.on('exit', (code, signal) => { exited = code ?? (signal ? -1 : null); });
    const until = Date.now() + (o.timeoutMs ?? 90_000);
    for (;;) {
      if (exited !== undefined) throw new StepFailed('trial start', `it stopped (exit ${exited}) before it answered: ${tailLine(out)}`);
      if (Date.now() > until) throw new StepFailed('trial start', `it didn't answer on its port in ${Math.round((o.timeoutMs ?? 90_000) / 1000)} s: ${tailLine(out)}`);
      const token = (() => { try { return readFileSync(join(novaHome, 'token'), 'utf8').trim(); } catch { return ''; } })();
      if (token) {
        const ok = await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { 'x-nova-token': token }, signal: AbortSignal.timeout(5_000) })
          .then(async r => r.status === 200 && typeof (await r.json())?.status === 'string', () => false);
        if (ok) { await o.whileUp?.({ port, home: novaHome }); return; }
      }
      await new Promise(r => setTimeout(r, 250));
    }
  } finally {
    if (child?.pid && exited === undefined) {
      const gone = new Promise(r => child!.once('exit', r));
      try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ }
      const t = setTimeout(() => { try { process.kill(-child!.pid!, 'SIGKILL'); } catch { /* gone */ } }, 10_000);
      await gone;
      clearTimeout(t);
    }
    if (child?.pid) live.delete(child.pid);
    rmSync(box, { recursive: true, force: true });
  }
}

// ---------- what came in, and what changed ----------

// GitHub's whole answers don't fit what runTool keeps (100 closed pull requests are about 2 MB): these are the fields Nova
// uses of them. A commit's message never comes in, since a stranger writes it.
export const COMPARE_JQ = '{status, ahead_by, commits: [.commits[]? | {sha, parents: [.parents[]? | {sha}]}], files: [.files[]? | {filename}]}';
export const CLOSED_JQ = '[.[] | {number, title, merge_commit_sha, merged_at, author_association, user: {login: .user.login, type: .user.type}}]';
/** One pull request of GitHub's closed list, as CLOSED_JQ reads it. */
export interface ClosedPr { number: number; title: string; merge_commit_sha?: string | null; merged_at?: string | null; author_association?: string | null; user?: { login?: string | null; type?: string | null } | null }
/** GitHub's compare of two commits, as COMPARE_JQ reads it: its commits' parents, first parent first. */
export interface Compared { status: string; ahead: number; commits: { sha: string; parents: string[] }[]; files: string[] }
/** GitHub's answer through COMPARE_JQ, read: no answer of another shape passes as an empty one. */
export function readCompared(c: any): Compared {
  if (typeof c?.status !== 'string' || !Array.isArray(c.commits)) throw new Error("GitHub's compare came in another shape.");
  return { status: c.status, ahead: Number(c.ahead_by) || 0, commits: c.commits.map((x: any) => ({ sha: String(x?.sha ?? ''), parents: (Array.isArray(x?.parents) ? x.parents : []).map((p: any) => String(p?.sha ?? '')) })), files: (Array.isArray(c.files) ? c.files : []).map((f: any) => String(f?.filename ?? '')).filter(Boolean) };
}

/**
 * The pull requests between two commits: those GitHub's list says merged at one of them. A number in a commit's message
 * counts for nothing. An outside one's title stays out, on the update panel and in the line after a switch: it reads by its
 * author.
 */
export function prsBetween(commits: { sha: string }[], closed: readonly ClosedPr[], viewer: string | null = null): { number: number; title: string }[] {
  const shas = new Set(commits.map(c => c.sha));
  const title = (p: ClosedPr) => { const by = String(p.user?.login ?? ''); return trustedActor(by, p.author_association, viewer, p.user?.type) ? p.title : `by ${by || 'an unknown author'}`; };
  return closed.filter(p => p.merged_at && p.merge_commit_sha && shas.has(p.merge_commit_sha)).map(p => ({ number: p.number, title: title(p) })).sort((a, b) => a.number - b.number);
}

/**
 * Why what main holds past the commit Nova runs isn't proved to be only the viewer's own merges, or null when it is. From
 * `head`, the first parents lead back to `from`, and each commit on the way must be the merge commit of a merged pull request
 * of the viewer's in GitHub's list. What isn't shown holds, so a rebase merge, a direct push or a merge a flood of closed
 * pull requests hid all hold. `commit` names the first commit no such pull request claims.
 */
export function unproved(head: string, from: string, viewer: string, c: Compared, closed: readonly ClosedPr[]): { why: string; commit?: string } | null {
  if (c.status !== 'ahead') return { why: `GitHub's compare says ${c.status}` };
  if (c.ahead > c.commits.length) return { why: `GitHub listed only ${c.commits.length} of its ${c.ahead} commits` };
  const own = new Set(closed.filter(p => p.merged_at && p.user?.login === viewer).map(p => p.merge_commit_sha));
  const parents = new Map(c.commits.map(x => [x.sha, x.parents]));
  let at = head;
  for (let left = c.commits.length; at !== from; left--) {
    if (!own.has(at)) return { why: `no pull request of ${viewer}'s claims commit ${short(at)}`, commit: at };
    const first = parents.get(at)?.[0];
    if (!first || left <= 0) return { why: `GitHub's compare doesn't lead from ${short(head)} back to ${short(from)}` };
    at = first;
  }
  return null;
}

export interface DepChanges { added: string[]; removed: string[]; changed: string[] }
/** The packages two package-lock.json files install, compared: added, removed and changed, as name@version. */
export function lockDiff(before: string | null, after: string | null): DepChanges {
  const read = (text: string | null) => {
    const m = new Map<string, string>();
    if (!text) return m;
    let j: any;
    try { j = JSON.parse(text); } catch { return m; }
    for (const [k, v] of Object.entries<any>(j?.packages ?? {})) {
      const name = /^node_modules\/((?:@[^/]+\/)?[^/]+)$/.exec(k)?.[1];
      if (name) m.set(name, String(v?.version ?? '?'));
    }
    return m;
  };
  const a = read(before), b = read(after), out: DepChanges = { added: [], removed: [], changed: [] };
  for (const [n, v] of b) if (!a.has(n)) out.added.push(`${n}@${v}`); else if (a.get(n) !== v) out.changed.push(`${n} ${a.get(n)} → ${v}`);
  for (const [n, v] of a) if (!b.has(n)) out.removed.push(`${n}@${v}`);
  for (const l of Object.values(out)) l.sort();
  return out;
}

// ---------- the first switch: the live config and role choices move to ~/.nova ----------

/** A role card's model and effort lines, read as roles.ts reads its front matter. */
function cardChoice(file: string): { model: string; effort: string | null } | null {
  try {
    const m = /^---\n([\s\S]*?)\n---/.exec(readFileSync(file, 'utf8'));
    if (!m) return null;
    const line = (k: string) => m[1].split('\n').find(l => l.startsWith(`${k}:`))?.slice(k.length + 1).trim() || null;
    const model = line('model');
    return model ? { model, effort: line('effort') } : null;
  } catch { return null; }
}

/**
 * The model and effort lines of the checkout's role cards that differ from the new release's: the owner's choices
 * from Settings, which lived in those cards before. Each becomes a role choice in ~/.nova unless the owner has one for
 * it already.
 * Returns them in words: "expert at max effort".
 */
export function carryRoleChoices(checkout: string, release: string, file: string): string[] {
  let have: Record<string, unknown> = {};
  try { have = JSON.parse(readFileSync(file, 'utf8')) ?? {}; } catch { /* none yet */ }
  const said: string[] = [], next: Record<string, unknown> = { ...have };
  let names: string[] = [];
  try { names = readdirSync(join(release, 'roles')).filter(f => f.endsWith('.md')).map(f => f.slice(0, -3)).sort(); } catch { return []; }
  for (const name of names) {
    if (Object.hasOwn(have, name)) continue;
    const mine = cardChoice(join(checkout, 'roles', `${name}.md`)), theirs = cardChoice(join(release, 'roles', `${name}.md`));
    if (!mine || !theirs || (mine.model === theirs.model && mine.effort === theirs.effort)) continue;
    next[name] = mine;
    said.push(mine.model === theirs.model ? `${name} at ${mine.effort ?? 'default'} effort` : `${name} on ${mine.model}${mine.effort ? ` at ${mine.effort} effort` : ''}`);
  }
  if (said.length) writeAtomic(file, JSON.stringify(next, null, 2) + '\n');
  return said;
}

/** Copies the live config into ~/.nova when none is there yet; never over one. Returns where it went, or null. */
export function copyLiveConfig(from: string, to: string): string | null {
  if (existsSync(to) || !existsSync(from)) return null;
  writeAtomic(to, readFileSync(from, 'utf8'));
  return to;
}

/**
 * Deletes releases past the kept ones: the running one, the previous one and the newest others up to KEEP besides
 * the running one stay. Only folders named by a full commit are ever removed, never `current`'s, and leftovers of a
 * build cut off (.building-*, .download-*, .trial-*) and release folders Nova has no record of go too, but only while
 * no build is under way: a build's own folders are its own until it ends.
 */
export function prune(home: string, running: string | null, busy = building(home)): string[] {
  const r = readRecord(home), cur = currentTarget(home);
  const others = r.releases.filter(x => x.sha !== running).sort((a, b) => (a.bad ? 1 : 0) - (b.bad ? 1 : 0) || b.builtAt - a.builtAt);
  const keep = new Set([running, cur, r.previous, r.pending?.sha, ...others.slice(0, KEEP).map(x => x.sha)].filter((x): x is string => !!x));
  const gone: string[] = [];
  for (const x of r.releases) if (!keep.has(x.sha)) { rmSync(releaseDir(home, x.sha), { recursive: true, force: true }); gone.push(x.sha); }
  if (gone.length) writeRecord(home, { ...r, releases: r.releases.filter(x => keep.has(x.sha)) });
  let names: string[] = [];
  try { names = readdirSync(releasesDir(home)); } catch { /* none */ }
  for (const n of names) {
    if (busy) break;
    if (SHA.test(n) && !keep.has(n) && !r.releases.some(x => x.sha === n)) { rmSync(releaseDir(home, n), { recursive: true, force: true }); gone.push(n); }
    else if (/^\.(building-|download-|trial-|current-)/.test(n)) rmSync(join(releasesDir(home), n), { recursive: true, force: true });
  }
  return gone;
}

/** A commit as the owner reads it: its first seven characters, or "your checkout" when there is none. */
export { short as shortSha };
