// A project's .env files, for the panel in the chat where the owner reads and edits them. Only their dashboard reaches this
// (agents are kept off Nova's port and out of its dashboard), and no value ever goes into an event, a log or the chat.
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';

/** .env, .env.local, .env.test, .env.example… */
export const ENV_NAME = /^\.env(\.[\w.-]+)?$/;
/** Folders that hold other people's code or build output, never a project's own settings. Dot-folders are skipped too. */
const SKIP = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', 'target', 'vendor', 'venv', '__pycache__', 'DerivedData', 'Pods']);
const DEPTH = 4;
const MAX_FILES = 60;
export const MAX_BYTES = 256 * 1024;

export class EnvError extends Error {
  readonly status: number;
  /** The file's current version, when a save found it changed on disk. */
  readonly version?: string;
  constructor(status: number, message: string, version?: string) { super(message); this.status = status; this.version = version; }
}

export interface EnvFile { path: string; size: number; modified: number }

const versionOf = (content: string) => createHash('sha256').update(content).digest('hex').slice(0, 16);

/** The project's .env files, its own folder first, by path relative to it. Symlinks are never followed. */
export function envFiles(root: string): EnvFile[] {
  const found: EnvFile[] = [];
  const walk = (dir: string, rel: string, depth: number) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (found.length >= MAX_FILES) return;
      const path = rel ? `${rel}/${e.name}` : e.name;
      if (e.isFile() && ENV_NAME.test(e.name)) {
        const st = lstatSync(join(dir, e.name));
        found.push({ path, size: st.size, modified: st.mtimeMs });
      } else if (e.isDirectory() && depth < DEPTH && !e.name.startsWith('.') && !SKIP.has(e.name)) walk(join(dir, e.name), path, depth + 1);
    }
  };
  walk(root, '', 1);
  const depth = (p: string) => p.split('/').length;
  return found.sort((a, b) => depth(a.path) - depth(b.path) || a.path.localeCompare(b.path));
}

/** The file a relative path names, only if it is a .env file of this project: no "..", no symlink, nothing outside it. */
function inside(root: string, rel: unknown): string {
  const p = String(rel ?? '');
  const parts = p.split(/[\\/]/), folders = parts.slice(0, -1);
  // exactly the files envFiles() lists: none in a dot-folder, someone else's code or build output, or too deep
  const listed = folders.length < DEPTH && !folders.some(s => s.startsWith('.') || SKIP.has(s));
  if (!p || p.startsWith('/') || parts.some(s => s === '..' || s === '' || s === '.') || !listed || !ENV_NAME.test(basename(p))) throw new EnvError(400, `${p || 'that'} is not one of the project's .env files`);
  const file = join(root, p);
  let real: string, top: string;
  try {
    if (!lstatSync(file).isFile()) throw new EnvError(400, `${p} is not a plain file`);
    real = realpathSync(file); top = realpathSync(root);
  } catch (e) {
    if (e instanceof EnvError) throw e;
    throw new EnvError(404, `${p} isn't there`);
  }
  if (!real.startsWith(top + sep)) throw new EnvError(400, `${p} is outside the project`);
  return file;
}

export function readEnv(root: string, rel: unknown): { path: string; content: string; version: string } {
  const file = inside(root, rel);
  if (lstatSync(file).size > MAX_BYTES) throw new EnvError(413, `${rel} is bigger than ${MAX_BYTES / 1024} KB`);
  const content = readFileSync(file, 'utf8');
  return { path: String(rel), content, version: versionOf(content) };
}

/** Saves the file if it is still the version the owner opened; otherwise says so, with the version now on disk. */
export function writeEnv(root: string, rel: unknown, content: unknown, version: unknown): { version: string } {
  const file = inside(root, rel);
  if (typeof content !== 'string') throw new EnvError(400, 'content required');
  if (Buffer.byteLength(content) > MAX_BYTES) throw new EnvError(413, `that is bigger than ${MAX_BYTES / 1024} KB`);
  const now = versionOf(readFileSync(file, 'utf8'));
  if (now !== version) throw new EnvError(409, `${rel} changed on disk since you opened it`, now);
  // a new file beside it, then a rename: the file is never half written, and it keeps its permissions
  const mode = lstatSync(file).mode & 0o777;
  const tmp = join(dirname(file), `.${basename(file)}.nova-${process.pid}-${Date.now()}`);
  try {
    writeFileSync(tmp, content, { mode });
    chmodSync(tmp, mode);
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return { version: versionOf(content) };
}
