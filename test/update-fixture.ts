// What the update tests share: gzipped tarballs written byte by byte (GitHub's own shape, and attacks on it), a fake
// GitHub that answers the update's gh calls through its tool runner, and a spy on every process anything in Nova starts.
import cp from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { runTool, type ToolCall, type ToolResult, type Tools } from '../src/releases.ts';

export interface TarItem { path: string; type?: 'file' | 'dir' | 'symlink' | 'hardlink' | 'fifo'; body?: string; link?: string }

function header(name: string, flag: string, size: number, link = '', mode = 0o644): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf8');
  h.write(mode.toString(8).padStart(7, '0') + '\0', 100, 'ascii');
  h.write('0000000\0', 108, 'ascii');
  h.write('0000000\0', 116, 'ascii');
  h.write(size.toString(8).padStart(11, '0') + '\0', 124, 'ascii');
  h.write('14000000000\0', 136, 'ascii');
  h.write('        ', 148, 'ascii');
  h.write(flag, 156, 'ascii');
  h.write(link, 157, 100, 'utf8');
  h.write('ustar\0', 257, 'ascii');
  h.write('00', 263, 'ascii');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
  return h;
}
const pad = (b: Buffer) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);
function paxBody(kv: Record<string, string>): Buffer {
  let s = '';
  for (const [k, v] of Object.entries(kv)) {
    const rest = ` ${k}=${v}\n`;
    let len = Buffer.byteLength(rest) + 1;
    while (String(len).length + Buffer.byteLength(rest) !== len) len = String(len).length + Buffer.byteLength(rest);
    s += `${len}${rest}`;
  }
  return Buffer.from(s, 'utf8');
}

/** A gzipped tarball as `git archive` makes GitHub's: a pax global header with the commit, then the entries. */
export function tarGz(items: TarItem[], comment: string | null = null): Buffer {
  const parts: Buffer[] = [];
  if (comment !== null) { const b = paxBody({ comment }); parts.push(header('pax_global_header', 'g', b.length), pad(b)); }
  for (const it of items) {
    const type = it.type ?? (it.path.endsWith('/') ? 'dir' : 'file');
    const flag = { file: '0', dir: '5', symlink: '2', hardlink: '1', fifo: '6' }[type];
    const body = type === 'file' ? Buffer.from(it.body ?? '', 'utf8') : Buffer.alloc(0);
    if (Buffer.byteLength(it.path) > 99 || Buffer.byteLength(it.link ?? '') > 99) { const b = paxBody({ path: it.path, ...(it.link ? { linkpath: it.link } : {}) }); parts.push(header('PaxHeader', 'x', b.length), pad(b)); }
    parts.push(header(it.path, flag, body.length, it.link ?? '', type === 'dir' ? 0o755 : 0o644), pad(body));
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
}

/** A Nova as GitHub's tarball of `sha` holds it, under GitHub's top folder. */
export function novaTarball(sha: string, files: Record<string, string>, extra: TarItem[] = []): Buffer {
  const top = `owner-nova-${sha.slice(0, 7)}/`;
  const dirs = new Set<string>([top]);
  for (const f of Object.keys(files)) { const parts = f.split('/'); for (let i = 1; i < parts.length; i++) dirs.add(top + parts.slice(0, i).join('/') + '/'); }
  return tarGz([...[...dirs].sort().map(path => ({ path, type: 'dir' as const })), ...Object.entries(files).map(([f, body]) => ({ path: top + f, body })), ...extra.map(e => ({ ...e, path: top + e.path }))], sha);
}

export interface FakeRelease { tarball: Buffer; lock?: string }
export interface Fake {
  /** The repository this GitHub answers for: a call for any other finds nothing. */
  repo: string;
  /** main's head on GitHub, which tests move. */
  head: string;
  releases: Map<string, FakeRelease>;
  /** What GitHub's compare answers for `from...to`, by `to`. */
  compare: Map<string, { commits: { sha: string; message: string; parents?: string[] }[]; files: string[]; status?: string; aheadBy?: number }>;
  closed: { number: number; title: string; merge_commit_sha: string | null; merged_at: string | null; user?: { login: string; type?: string }; author_association?: string }[];
  /** npm's results: what `npm ci` and the typecheck exit with. */
  npm: { ci: number; typecheck: number };
  /** Every tool call the update made, as it made it. */
  calls: ToolCall[];
  /** The gh paths asked for. */
  gh: string[];
  /** GitHub refuses everything while set. */
  down: boolean;
}

/** A fake GitHub behind the update's tool runner: gh answers from `fake`; tar and cp run for real; npm is faked. */
export function fakeTools(fake: Fake): Tools {
  return async (c: ToolCall): Promise<ToolResult> => {
    fake.calls.push({ ...c, env: { ...c.env } });
    if (c.file === 'gh') {
      const path = c.args.filter(a => !a.startsWith('-') && a !== 'api' && !a.startsWith('Accept:')).at(-1)!;
      fake.gh.push(path);
      if (fake.down) return { code: 1, stdout: '', stderr: 'gh: HTTP 503', timedOut: false };
      const ok = (body: unknown) => ({ code: 0, stdout: typeof body === 'string' ? body : JSON.stringify(body), stderr: '', timedOut: false });
      let m: RegExpExecArray | null;
      const at = path.startsWith(`repos/${fake.repo}/`) ? path.slice(`repos/${fake.repo}/`.length) : '';
      if (/^git\/ref\/heads\/main$/.test(at)) return ok({ ref: 'refs/heads/main', object: { sha: fake.head, type: 'commit' } });
      if ((m = /^tarball\/([0-9a-f]{40})$/.exec(at))) {
        const r = fake.releases.get(m[1]);
        if (!r) return { code: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)', timedOut: false };
        writeFileSync(c.stdoutTo!, r.tarball);
        return { code: 0, stdout: '', stderr: '', timedOut: false };
      }
      if ((m = /^compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/.exec(at))) {
        const x = fake.compare.get(m[2]) ?? { commits: [], files: [] };
        return ok({ status: x.status ?? 'ahead', ahead_by: x.aheadBy ?? x.commits.length, commits: x.commits.map(k => ({ sha: k.sha, parents: (k.parents ?? []).map(p => ({ sha: p })), commit: { message: k.message } })), files: x.files.map(filename => ({ filename })) });
      }
      if (/^pulls\?/.test(at)) return ok(fake.closed);
      if ((m = /^contents\/package-lock\.json\?ref=([0-9a-f]{40})$/.exec(at))) {
        const r = fake.releases.get(m[1]);
        return r?.lock ? ok(r.lock) : { code: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)', timedOut: false };
      }
      return { code: 1, stdout: '', stderr: `gh: no such fake endpoint ${path}`, timedOut: false };
    }
    if (c.file === '/usr/bin/tar' || c.file === '/bin/cp') return runTool(c);
    if (c.file === process.execPath && c.args[0]?.endsWith('npm-cli.js')) {
      if (c.args[1] === 'ci') {
        if (!fake.npm.ci) { mkdirSync(join(c.cwd, 'node_modules', 'installed-by-npm-ci'), { recursive: true }); return { code: 0, stdout: 'added 6 packages', stderr: '', timedOut: false }; }
        return { code: fake.npm.ci, stdout: '', stderr: 'npm ERR! code ERESOLVE\nnpm ERR! could not resolve zod@9', timedOut: false };
      }
      if (c.args[1] === 'run' && c.args[2] === 'typecheck') return fake.npm.typecheck ? { code: fake.npm.typecheck, stdout: "src/main.ts(3,1): error TS2304: Cannot find name 'oops'.", stderr: '', timedOut: false } : { code: 0, stdout: '', stderr: '', timedOut: false };
    }
    return { code: 127, stdout: '', stderr: `not in the fake: ${c.file} ${c.args.join(' ')}`, timedOut: false };
  };
}

export function newFake(head: string, repo = 'owner/nova'): Fake {
  return { repo, head, releases: new Map(), compare: new Map(), closed: [], npm: { ci: 0, typecheck: 0 }, calls: [], gh: [], down: false };
}

/** Every process anything in this test process starts, by any of child_process's ways, until restored. */
export function spyProcesses() {
  const calls: { how: string; file: string; args: string[]; cwd: string; env: Record<string, string> | null }[] = [];
  const names = ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork'] as const;
  const orig = Object.fromEntries(names.map(n => [n, (cp as any)[n]]));
  for (const n of names) {
    (cp as any)[n] = function (this: unknown, file: unknown, ...rest: any[]) {
      const args = Array.isArray(rest[0]) ? rest[0].map(String) : [];
      const opts = (Array.isArray(rest[0]) ? rest[1] : rest[0]) ?? {};
      calls.push({ how: n, file: String(file), args, cwd: String(opts?.cwd ?? process.cwd()), env: opts?.env ? { ...opts.env } : null });
      return orig[n].call(this, file, ...rest);
    };
  }
  syncBuiltinESMExports();
  return {
    calls,
    /** The calls that ran git, by name or through a shell. */
    git: () => calls.filter(c => /(^|\/)git$/.test(c.file) || (/(^|\/)(zsh|bash|sh)$/.test(c.file) && /(^|[\s;&|(])git(\s|$)/.test(c.args.join(' '))) || (['exec', 'execSync'].includes(c.how) && /(^|[\s;&|(])git(\s|$)/.test(c.file))),
    restore() { for (const n of names) (cp as any)[n] = orig[n]; syncBuiltinESMExports(); },
  };
}

export const sha = (c: string) => c.repeat(40).slice(0, 40);
export async function until(cond: () => boolean, ms = 5_000, what = 'the condition') {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise(r => setTimeout(r, 10)); }
}
