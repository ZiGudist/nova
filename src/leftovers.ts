// What an agent's run leaves running. Prospero's rule: "The whole process tree lives and dies together." When an
// expert's run ends, and when its task ends, every process whose working folder is one of the run's own folders stops:
// a dev server, a watcher, a test that never ended. They are found by folder, never by name or pattern, so nothing of
// another task, of the owner's or of Nova's own is touched, and no agent needs `pkill`.
import { realpathSync } from 'node:fs';
import { run } from './shell.ts';

/** A process found working in one of the folders. */
export interface Leftover { pid: number; command: string; cwd: string }

const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };

/** The processes whose working folder is one of `dirs` or inside it, from lsof; never Nova itself or `exclude`. */
export async function leftovers(dirs: string[], exclude: number[] = []): Promise<Leftover[]> {
  const roots = [...new Set(dirs.filter(Boolean).map(real))].filter(r => r !== '/');
  if (!roots.length) return [];
  // each process's working folder, one field a line: p<pid>, c<command>, f<fd>, n<path>. lsof exits 1 when some
  // process can't be read (another user's), and its output still holds the rest
  const r = await run('/usr/sbin/lsof -nP -w -d cwd -F pcn', '/', { timeoutMs: 30_000 });
  const found: Leftover[] = [];
  let pid = 0, command = '';
  for (const line of r.stdout.split('\n')) {
    const k = line[0], v = line.slice(1);
    if (k === 'p') { pid = Number(v); command = ''; }
    else if (k === 'c') command = v;
    else if (k === 'n' && pid > 1 && pid !== process.pid && !exclude.includes(pid) && roots.some(root => v === root || v.startsWith(`${root}/`))) found.push({ pid, command, cwd: v });
  }
  return found;
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Stops what `leftovers` finds in `dirs`: a SIGTERM, then a SIGKILL for any still there after `graceMs`. What it stopped. */
export async function stopLeftovers(dirs: string[], opts: { exclude?: number[]; graceMs?: number } = {}): Promise<Leftover[]> {
  const found = await leftovers(dirs, opts.exclude);
  for (const p of found) { try { process.kill(p.pid, 'SIGTERM'); } catch { /* gone already */ } }
  if (!found.length) return found;
  const until = Date.now() + (opts.graceMs ?? 2000);
  while (Date.now() < until && found.some(p => alive(p.pid))) await new Promise(r => setTimeout(r, 100));
  for (const p of found) if (alive(p.pid)) { try { process.kill(p.pid, 'SIGKILL'); } catch { /* gone */ } }
  return found;
}
