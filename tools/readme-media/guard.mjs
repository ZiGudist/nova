// Who may make the README's images. A scan can't read a picture's pixels, so this is the real guard over what they show:
// they come only from a throwaway Nova home and config. It refuses when either is unset, is the real one however it is
// written, or already holds anything, since a copy of real data would pass any other test. It loads only Node's own
// modules: nothing of Nova's runs before it has answered.
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOW = 'Run it as: NOVA_HOME="$(mktemp -d)" NOVA_CONFIG="$(mktemp -d)/nova.config.json" node tools/readme-media/make.mjs';
/** Before Nova's first switch the checkout's config is the live one. */
const CHECKOUT_CONFIG = fileURLToPath(new URL('../../nova.config.json', import.meta.url));

const given = v => (typeof v === 'string' && v.trim() ? v : null);
/** As Nova reads NOVA_HOME: `~` is the home folder, and a relative path starts here. */
const full = p => resolve(p === '~' || p.startsWith('~/') ? join(homedir(), p.slice(1)) : p);
/** A Mac's disk reads a name in any case, and in either Unicode form. */
const key = p => p.normalize('NFC').toLowerCase();
const same = (a, b) => key(a) === key(b);
const inside = (p, root) => key(p).startsWith(`${key(root)}${sep}`);

/**
 * A path as the disk reads it: links followed through its deepest parent that exists, and the rest as written. Null for
 * a link that leads nowhere, which a write would follow to wherever it points.
 */
function onDisk(path) {
  const rest = [];
  for (let at = path; ; at = dirname(at)) {
    try { return join(realpathSync(at), ...rest); } catch { /* not there yet, or not this process's to look at: its parent decides */ }
    try { if (lstatSync(at).isSymbolicLink()) return null; } catch { /* not there */ }
    if (dirname(at) === at) return path;
    rest.unshift(basename(at));
  }
}

/** Where the real home is, by $HOME and by the password database, so a changed HOME doesn't move it. */
function realHomes() {
  const homes = [homedir()];
  try { homes.push(userInfo().homedir); } catch { /* this user has no entry */ }
  return [...new Set(homes)].map(h => join(h, '.nova'));
}

/** Why the tool must not run with these, or null. */
export function refusal(env) {
  for (const name of ['NOVA_HOME', 'NOVA_CONFIG']) if (!given(env[name])) return `${name} is not set. ${HOW}`;
  const paths = { NOVA_HOME: onDisk(full(env.NOVA_HOME)), NOVA_CONFIG: onDisk(full(env.NOVA_CONFIG)) };
  for (const [name, p] of Object.entries(paths)) if (!p) return `${name} is a link that leads nowhere. ${HOW}`;
  for (const [name, p] of Object.entries(paths)) {
    for (const real of realHomes().flatMap(r => [r, onDisk(r)]).filter(Boolean)) {
      // experts' worktrees, and the critic's copy of one, live under the real home, and hold nothing of it
      if ((same(p, real) || inside(p, real)) && !inside(p, join(real, 'worktrees'))) return `${name} is the real Nova home or inside it. ${HOW}`;
    }
  }
  if (same(paths.NOVA_CONFIG, CHECKOUT_CONFIG) || same(paths.NOVA_CONFIG, onDisk(CHECKOUT_CONFIG) ?? CHECKOUT_CONFIG)) return `NOVA_CONFIG is the checkout's nova.config.json, the real config before Nova's first switch. ${HOW}`;
  try {
    if (readdirSync(paths.NOVA_HOME).length) return `NOVA_HOME already holds files: a throwaway home starts empty. ${HOW}`;
  } catch (e) {
    if (e.code !== 'ENOENT') return `NOVA_HOME can't be read as a folder (${e.code}). ${HOW}`;
  }
  try { lstatSync(paths.NOVA_CONFIG); return `NOVA_CONFIG already exists: the tool writes its own invented one. ${HOW}`; } catch (e) {
    if (e.code !== 'ENOENT') return `NOVA_CONFIG can't be looked at (${e.code}). ${HOW}`;
  }
  return null;
}

/** The two paths as the guard judged them. Nova must read these, and not the words they were given in. */
export const throwaway = env => ({ home: onDisk(full(env.NOVA_HOME)), config: onDisk(full(env.NOVA_CONFIG)) });
