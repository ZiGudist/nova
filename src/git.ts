// Git operations the harness does on agents' behalf: worktrees, integration, diffs, push.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { novaHome } from './config.ts';
import { within } from './policy.ts';
import { real } from './sandbox.ts';
import { must, q, run, tail, toolPath } from './shell.ts';

/** How long a failed fetch waits before each of its three retries: a network or GitHub hiccup shouldn't fail a job. */
export const FETCH_WAITS = [2_000, 4_000, 8_000];

/** Runs `fn`, and again after each wait while it throws; the last error is the one that counts. */
export async function retry<T>(fn: () => Promise<T>, waits: readonly number[]): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) {
      if (i >= waits.length) throw e;
      await new Promise(r => setTimeout(r, waits[i]));
    }
  }
}

/**
 * Fetches a remote's branch `base` into `<remote>/<base>`, which callers then read by name. The refspec names both ends
 * in full and forces the update, so afterwards `<remote>/<base>` is where the branch is on the remote: a tag of the
 * same name isn't taken for it, and neither a ref moved in the checkout (which every job of the project shares) nor a
 * remote whose fetch lines are gone leaves it anywhere else. It brings no tags into the checkout, as a fetch of the
 * bare name never did. `base` is a branch name.
 */
export async function fetchBase(repo: string, remote: string, base: string, waits: readonly number[] = FETCH_WAITS) {
  await retry(async () => {
    const r = await run(`git fetch --no-tags ${q(remote)} ${q(`+refs/heads/${base}:refs/remotes/${remote}/${base}`)}`, repo, { timeoutMs: 180_000 });
    if (r.code !== 0) throw new Error(`git fetch ${remote} ${base} failed (${r.code}): ${tail(r.stderr || r.stdout, 1500)}`);
  }, waits);
}

/**
 * Fetches a remote's branch, as fetchBase does, and gives the commit it is at there. The commit is read from this fetch's
 * own output, never from a ref in the checkout afterwards, which an agent's shell can move (or stop a fetch from moving).
 * The branch is named in full, so a tag of the same name is never taken for it. The remote's URL still comes from the
 * checkout's config: this stops a moved ref or a removed fetch line, not a script that rewrites the remote (the same
 * limit as hardStop's).
 */
export async function fetchTip(repo: string, remote: string, base: string, waits: readonly number[] = FETCH_WAITS): Promise<string> {
  return retry(async () => {
    const r = await run(`git fetch --porcelain --no-recurse-submodules ${q(remote)} ${q(`refs/heads/${base}`)}`, repo, { timeoutMs: 180_000 });
    if (r.code !== 0) throw new Error(`git fetch ${remote} ${base} failed (${r.code}): ${tail(r.stderr || r.stdout, 1500)}`);
    // one line per ref: "<flag> <old> <new> <ref>", and FETCH_HEAD is always there, whatever the remote's fetch lines say
    const fetched = [...r.stdout.matchAll(/^. [0-9a-f]+ ([0-9a-f]+) FETCH_HEAD$/gm)].map(m => m[1]);
    if (fetched.length !== 1 || !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(fetched[0])) throw new Error(`git fetch ${remote} ${base} named no one commit: ${tail(r.stdout, 300)}`);
    return fetched[0];
  }, waits);
}

// ---------- dependency folders: installed once per job, cloned into its other worktrees ----------

/** Lockfiles Nova knows, in the order it looks for them: the install each one means, and the folder that install fills. */
export const LOCKFILES = [
  { file: 'pnpm-lock.yaml', install: 'pnpm install --frozen-lockfile', deps: 'node_modules' },
  { file: 'package-lock.json', install: 'npm ci', deps: 'node_modules' },
  { file: 'yarn.lock', install: 'yarn install --frozen-lockfile', deps: 'node_modules' },
  { file: 'uv.lock', install: 'uv sync', deps: '.venv' },
] as const;

/** Files git tracks in a worktree that match pathspecs (a * matches across folders), outside any dependency folder. */
async function tracked(wt: string, specs: string[]): Promise<string[]> {
  const r = await run(`git ls-files -z -- ${specs.map(q).join(' ')}`, wt, { timeoutMs: 60_000 });
  if (r.code !== 0) throw new Error(`git ls-files failed: ${tail(r.stderr, 300)}`);
  return r.stdout.split('\0').filter(f => f && !f.split('/').some(d => d === 'node_modules' || d === '.venv'));
}

/**
 * What a worktree's dependencies are installed from: its tracked lockfiles' contents and the setup commands. Null when
 * there is no lockfile to go by, or one isn't a plain file (a link could point anywhere).
 */
export async function depsFingerprint(wt: string, setup: string): Promise<string | null> {
  const files = (await tracked(wt, LOCKFILES.map(l => `*${l.file}`))).sort();
  if (!files.length) return null;
  const h = createHash('sha256').update(setup);
  for (const f of files) {
    try { if (!lstatSync(join(wt, f)).isFile()) return null; } catch { return null; }
    h.update(`\0${f}\0`).update(readFileSync(join(wt, f)));
  }
  return h.digest('hex');
}

/** The dependency folders installs filled in a worktree: node_modules beside each package.json, .venv beside each uv.lock or pyproject.toml. */
export async function depFolders(wt: string): Promise<string[]> {
  const folders = new Set((await tracked(wt, ['*package.json', '*uv.lock', '*pyproject.toml'])).map(f => join(dirname(f), basename(f) === 'package.json' ? 'node_modules' : '.venv')));
  // a real folder, never a link: what Nova copies has to be what the install made
  return [...folders].filter(d => { try { const st = lstatSync(join(wt, d)); return st.isDirectory() && !st.isSymbolicLink(); } catch { return false; } }).sort();
}

/**
 * Gives a worktree the dependency folders of another by APFS clone (copy-on-write: no new disk space, no network),
 * links kept as links, then points what names the old place at the new one: the command shims in node_modules/.bin,
 * and a venv's scripts and .pth paths, so the copy runs its own code. It all runs in the target's sandbox, so whatever
 * the folders hold lands only inside the target. A folder already there is left as it is.
 */
export async function cloneDeps(from: string, to: string, folders: string[], sandbox: string) {
  for (const d of folders) {
    const src = join(from, d), dst = join(to, d);
    if (existsSync(dst) || !existsSync(dirname(dst))) continue;
    const r = await run(`/bin/cp -cRP ${q(src)} ${q(dst)}`, to, { sandbox, timeoutMs: 15 * 60_000 });
    if (r.code !== 0) throw new Error(`copying ${d} failed: ${tail(r.stderr || r.stdout, 600)}`);
    // zsh's (.) takes plain files only, never links; grep -I leaves binary files (compiled code) as they are. The longer
    // of the two spellings goes first: /var/… is inside /private/var/…
    const moved = `setopt null_glob; files=(${q(dst)}/.bin/*(.) ${q(dst)}/bin/*(.) ${q(dst)}/lib/python*/site-packages/*.pth(.) ${q(dst)}/lib/python*/site-packages/__editable__*(.)); (( $#files )) || exit 0; `
      + `/usr/bin/grep -lIF --null -e "$DEPS_FROM/" -e "$DEPS_REAL/" -- $files | /usr/bin/xargs -0 /usr/bin/perl -pi -e 'for my $f (sort { length($b) <=> length($a) } $ENV{DEPS_FROM}, $ENV{DEPS_REAL}) { s/\\Q$f\\E\\//$ENV{DEPS_TO}\\//g }'`;
    const m = await run(moved, to, { sandbox, timeoutMs: 120_000, env: { ...process.env, DEPS_FROM: from, DEPS_REAL: real(from), DEPS_TO: to } });
    if (m.code !== 0) throw new Error(`moving ${d}'s paths failed: ${tail(m.stderr || m.stdout, 600)}`);
  }
}

/** Creates a worktree on a new branch cut from `from`, or reuses it if it already exists. */
export async function addWorktree(repo: string, path: string, branch: string, from: string) {
  if (existsSync(path)) return;
  mkdirSync(dirname(path), { recursive: true });
  const exists = (await run(`git rev-parse --verify --quiet ${q('refs/heads/' + branch)}`, repo)).code === 0;
  await must(exists ? `git worktree add ${q(path)} ${q(branch)}` : `git worktree add -b ${q(branch)} ${q(path)} ${q(from)}`, repo);
}

/**
 * A worktree on `branch`, which is set to `from` first, whether it existed or not; or the one already there. A reopened
 * slice's branch, which held what it published, goes to its pull request's head. Only ever one of Nova's own branches:
 * anything else (the owner's) is refused, never reset.
 */
export async function resetWorktree(repo: string, path: string, branch: string, from: string) {
  if (!branch.startsWith('nova/')) throw new Error(`${branch} isn't one of Nova's branches, so Nova never resets it.`);
  if (existsSync(path)) return;
  mkdirSync(dirname(path), { recursive: true });
  await must(`git worktree add -B ${q(branch)} ${q(path)} ${q(from)}`, repo);
}

/** A worktree at `from` on no branch, or the one already there: a lead's, whose commits reach no branch. */
export async function addDetached(repo: string, path: string, from: string) {
  if (existsSync(path)) return;
  mkdirSync(dirname(path), { recursive: true });
  await must(`git worktree add --detach ${q(path)} ${q(from)}`, repo);
}

export async function removeWorktree(repo: string, path: string) {
  if (!existsSync(path)) return;
  await run(`git worktree remove --force ${q(path)}`, repo);
}

export async function head(wt: string) { return must('git rev-parse HEAD', wt); }

/**
 * A worktree back at a commit once code has run in it, in that code's sandbox (checkProfile): that code could rewrite its
 * index, which names the files git writes. HEAD and the index go back, so what it staged or committed goes; then the
 * files git sees differ, by name, not `checkout -- .`: the sandbox hides .env files from git, which then fails to write
 * them over, or to look at them once written. They stay as they are, and no check can read them. What is left over goes:
 * perl's -U deletes without looking first, since git clean stops at a .env it can't look at. What git ignores stays: the
 * dependencies. Its exit code is 0 only when all of this worked.
 */
export function restoreTree(wt: string, commit: string, sandbox: string) {
  const g = 'git -c core.hooksPath=/dev/null';
  return run([
    `${g} reset -q ${q(commit)}`,
    `git diff-files --name-only -z | /usr/bin/xargs -0 ${g} checkout --`,
    "git ls-files -z -o --exclude-standard | /usr/bin/perl -U -0ne 'chomp; unlink'",
    'git clean -fdq',
  ].join(' && '), wt, { timeoutMs: 120_000, sandbox });
}

/**
 * The commit a branch is at, and the one HEAD is at in the worktree that has it checked out: the same, unless something
 * moved one of them. Agents' sandboxes keep only the owner's refs, so another job's agent can move a nova/… branch.
 */
export async function tips(wt: string, branch: string): Promise<{ branch: string; head: string }> {
  return { branch: await must(`git rev-parse --verify ${q(`refs/heads/${branch}^{commit}`)}`, wt), head: await must(`git rev-parse --verify ${q('HEAD^{commit}')}`, wt) };
}

/** The git folder a checkout and all its worktrees share: their objects, refs, hooks and config. */
export async function commonDir(repo: string) { return must('git rev-parse --path-format=absolute --git-common-dir', repo); }

/**
 * What in a checkout's git folder is the owner's, for the sandboxes to keep as it is: their branches and tags (all but Nova's
 * nova/… branches) with their logs, the packed refs that hold most of them, and the HEAD and index of each checkout of theirs,
 * the main one and every worktree that isn't Nova's. An agent's commits, fetches and stashes write none of it.
 */
export function ownersGit(cwd: string, novaHome: string): string[] {
  const git = (...args: string[]) => { try { return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 10_000, env: { ...process.env, PATH: toolPath() }, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };
  const found = git('rev-parse', '--path-format=absolute', '--git-common-dir');
  if (!found) return [];
  const common = real(found), worktrees = join(common, 'worktrees'), nova = real(join(novaHome, 'worktrees'));
  const refs = git('for-each-ref', '--format=%(refname)', 'refs/heads/', 'refs/tags/').split('\n').filter(r => r && !r.startsWith('refs/heads/nova/'));
  // a worktree's gitdir file says where it is checked out; one that can't be read counts as the owner's
  const where = (id: string) => { try { return real(dirname(readFileSync(join(worktrees, id, 'gitdir'), 'utf8').trim())); } catch { return ''; } };
  let checkouts: string[] = [];
  try { checkouts = readdirSync(worktrees).filter(id => !within(where(id), nova)).map(id => join(worktrees, id)); } catch { /* no other worktrees */ }
  return [join(common, 'packed-refs'), ...[common, ...checkouts].flatMap(d => [join(d, 'HEAD'), join(d, 'index')]), ...refs.flatMap(r => [join(common, r), join(common, 'logs', r)])];
}

/**
 * The pathspecs of Claude Code's project files, quoted for git's command line: at any depth, every file in a .claude
 * folder, and a .claude that is itself a symlink or a file. In any case, since macOS's disk reads .CLAUDE/ as .claude/.
 * A name that only starts like it (.claude-notes) isn't one.
 */
const CLAUDE_FILES = [':(glob,icase)**/.claude/**', ':(glob,icase)**/.claude'].map(q).join(' ');

/** The files in .claude folders `to` changes since it left `from`, as git's three-dot diff has them: each path once, a rename as its two. */
async function claudeDiff(wt: string, from: string, to: string): Promise<string[]> {
  const r = await run(`git diff --no-renames --name-only -z ${q(`${from}...${to}`)} -- ${CLAUDE_FILES}`, wt, { timeoutMs: 120_000 });
  if (r.code !== 0) throw new Error(`git diff ${from}...${to} failed (${r.code}): ${tail(r.stderr, 1500)}`);
  return r.stdout.split('\0').filter(Boolean);
}

/**
 * The files in .claude folders that a branch (or commit) would bring into the branch checked out in `jobWt` as its own.
 * Without `base`, every one it changes since it left that branch. `base` is the base branch's commit as just fetched:
 * then what reached the branch only by merging the base is the owner's and doesn't count. Of the files a pull request
 * into the base would show, from the job branch or from this branch, one counts when this branch changes it (the
 * owner's own too, in a pull request a job continues), or when only this branch's would show it: a change of its own,
 * inside a merge or not, or an edit or undo of what the base changed. Sorted.
 */
export async function claudeChanges(jobWt: string, branch: string, base?: string): Promise<string[]> {
  const own = await claudeDiff(jobWt, 'HEAD', branch);
  if (base === undefined) return own;
  const mine = new Set(own), shown = new Set(await claudeDiff(jobWt, base, branch)), before = new Set(await claudeDiff(jobWt, base, 'HEAD'));
  return [...new Set([...shown, ...before])].filter(f => mine.has(f) || !before.has(f)).sort();
}

/** Whether a commit a branch brings since it left the branch checked out in `jobWt` changes a file in a .claude folder from one of its parents. */
export async function claudeTouched(jobWt: string, branch: string): Promise<boolean> {
  return (await must(`git rev-list --full-history -n 1 ${q(`HEAD..${branch}`)} -- ${CLAUDE_FILES}`, jobWt)) !== '';
}

/** What `git status` shows changed or untracked in a worktree, one line per path. */
export async function uncommitted(wt: string): Promise<string[]> {
  return (await must('git status --porcelain', wt)).split('\n').filter(Boolean);
}

export async function isClean(wt: string): Promise<boolean> {
  return (await must('git status --porcelain', wt)) === '';
}

/** The files a branch changes since it left `base`: what its pull request would show. */
export async function changedFiles(wt: string, base: string, head = 'HEAD'): Promise<string[]> {
  const r = await run(`git diff --name-only ${q(`${base}...${head}`)}`, wt, { timeoutMs: 60_000 });
  if (r.code !== 0) throw new Error(`git diff failed: ${tail(r.stderr, 300)}`);
  return r.stdout.split('\n').filter(Boolean);
}

export async function commitsAhead(wt: string, base: string, head = 'HEAD'): Promise<string[]> {
  const out = await must(`git log --oneline ${q(`${base}..${head}`)}`, wt);
  return out ? out.split('\n') : [];
}

/**
 * Merges into the job branch checked out in `jobWt`: `what`, or `commit` when given, the one that is merged. Its message goes
 * out with the branch and names no step's branch, whose name holds its title's words.
 */
export async function integrate(jobWt: string, what: string, commit = what): Promise<{ ok: true } | { ok: false; conflicts: string[]; detail: string }> {
  const r = await run(`git merge --no-ff --no-edit -m ${q(`Merge ${what} into the job branch`)} ${q(commit)}`, jobWt, { timeoutMs: 120_000 });
  if (r.code === 0) return { ok: true };
  const conflicts = (await run('git diff --name-only --diff-filter=U', jobWt)).stdout.trim().split('\n').filter(Boolean);
  await run('git merge --abort', jobWt);
  return { ok: false, conflicts, detail: (r.stdout + r.stderr).slice(-2000) };
}

/** What `head` changes since it left `base`: the worktree's HEAD, or the commit a job's gates judge. */
export async function diff(wt: string, base: string, maxBytes = 150_000, head = 'HEAD'): Promise<{ stat: string; patch: string; truncated: boolean }> {
  const range = q(`${base}...${head}`);
  const stat = await must(`git diff --stat ${range}`, wt);
  const full = (await run(`git diff ${range}`, wt, { timeoutMs: 60_000 })).stdout;
  return { stat, patch: full.slice(0, maxBytes), truncated: full.length > maxBytes };
}

/**
 * Pushes one of the owner's branches from their own checkout, on their word: only what is new on it, and never forced.
 * GitHub's copy is read with ls-remote, so nothing in their checkout moves. A branch GitHub has commits on that their
 * checkout doesn't is refused, and they pull first; git itself refuses anything but a fast-forward too.
 */
export async function pushOwnBranch(repo: string, remote: string, branch: string): Promise<{ from: string | null; to: string; commits: string[] }> {
  const to = (await run(`git rev-parse --verify --quiet ${q(`refs/heads/${branch}^{commit}`)}`, repo)).stdout.trim();
  if (!to) throw new Error(`There is no branch ${branch} in ${repo}.`);
  const ls = await run(`git ls-remote --heads ${q(remote)} ${q(`refs/heads/${branch}`)}`, repo, { timeoutMs: 60_000 });
  if (ls.code !== 0) throw new Error(`Couldn't read ${branch} on ${remote}: ${tail((ls.stderr || ls.stdout).trim(), 400)}`);
  const from = ls.stdout.split('\n').map(l => l.trim().split(/\s+/)).find(([, ref]) => ref === `refs/heads/${branch}`)?.[0] ?? null;
  if (from === to) return { from, to, commits: [] };
  if (from) {
    const pull = `git -C ${q(repo)} pull --ff-only ${remote} ${branch}`;
    if ((await run(`git cat-file -e ${q(`${from}^{commit}`)}`, repo)).code !== 0) throw new Error(`${remote}'s ${branch} has commits this checkout doesn't have (it is at ${from.slice(0, 7)}). Pull them first: ${pull}`);
    if ((await run(`git merge-base --is-ancestor ${q(to)} ${q(from)}`, repo)).code === 0) throw new Error(`${branch} here is behind ${remote}'s (${to.slice(0, 7)} here, ${from.slice(0, 7)} there), so there is nothing new to push. Pull it: ${pull}`);
    if ((await run(`git merge-base --is-ancestor ${q(from)} ${q(to)}`, repo)).code !== 0) throw new Error(`${branch} here and ${remote}'s ${branch} have gone different ways (${to.slice(0, 7)} here, ${from.slice(0, 7)} there). Pushing would overwrite commits, which Nova never does: merge or rebase them first.`);
  }
  // what goes out: the commits GitHub doesn't have yet, newest first
  const log = await must(from ? `git log --format='%h %s' -n 30 ${q(`${from}..${to}`)}` : `git log --format='%h %s' -n 30 ${q(to)} --not --remotes=${q(remote)}`, repo);
  await must(`git push ${q(remote)} ${q(`refs/heads/${branch}:refs/heads/${branch}`)}`, repo, { timeoutMs: 180_000 });
  return { from, to, commits: log ? log.split('\n') : [] };
}

/**
 * Pushes exactly the commit `sha` to `branch`: the one a job's gates judged, never whatever its worktree's HEAD is by
 * then. Never forced, so the remote takes it only as a fast-forward. A bare commit as the source sets no upstream (-u
 * needs a local branch), and nothing in Nova reads one.
 */
export async function push(wt: string, remote: string, branch: string, sha: string) {
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) throw new Error(`not a commit to push: ${sha}`);
  await must(`git push ${q(remote)} ${q(`${sha}:refs/heads/${branch}`)}`, wt, { timeoutMs: 180_000 });
}

/** Who a worktree commits as, for that worktree alone: its own setting wins over the checkout's shared one. */
export async function setIdentity(wt: string, name: string, address: string) {
  const r = await run(`git config --worktree user.name ${q(name)} && git config --worktree user.email ${q(address)}`, wt);
  // not its command: an error goes to the log, and the name is a word the owner may keep private
  if (r.code !== 0) throw new Error(`git couldn't set who this worktree commits as (${r.code})`);
}

/** A branch under its new name, in the worktree that has it checked out. False when git refused. */
export async function renameBranch(wt: string, from: string, to: string): Promise<boolean> {
  return (await run(`git branch -m ${q(from)} ${q(to)}`, wt)).code === 0;
}

/** owner/name when a remote URL (https or ssh) points at GitHub, otherwise null. */
export function parseGithubUrl(url: string): string | null {
  const m = /github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

/** owner/name when the remote is on GitHub, otherwise null. Read from the URL as configured, before any insteadOf rewriting. */
export async function githubRepo(repo: string, remote: string): Promise<string | null> {
  return parseGithubUrl((await run(`git config --get ${q(`remote.${remote}.url`)}`, repo)).stdout);
}

export interface Remote { name: string; url: string; github: string | null }

/** The checkout's remotes and the GitHub repository each one points at, as configured. Local and quick, so it doesn't wait. */
export function remotes(repo: string): Remote[] {
  let out: string;
  try {
    out = execFileSync('git', ['config', '--get-regexp', '^remote\\..*\\.url$'], { cwd: repo, encoding: 'utf8', timeout: 10_000, env: { ...process.env, PATH: toolPath() }, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { return []; }
  const found = new Map<string, Remote>();
  for (const line of out.split('\n')) {
    const m = /^remote\.(.+)\.url (.+)$/.exec(line);
    if (m && !found.has(m[1])) found.set(m[1], { name: m[1], url: m[2], github: parseGithubUrl(m[2]) });
  }
  return [...found.values()];
}

/** The remote that points at a GitHub repository (owner/name; GitHub ignores case), or null when none does. */
export function remoteFor(repo: string, slug: string): string | null {
  const want = slug.toLowerCase();
  return remotes(repo).find(r => r.github?.toLowerCase() === want)?.name ?? null;
}

export const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || 'job';

/**
 * What GitHub says of a repository's visibility at this moment; a failed read or any other answer throws. No cache and no
 * setting, so what rests on it changes as soon as the repository does.
 */
export async function repoVisibility(repo: string): Promise<'public' | 'private' | 'internal'> {
  const r = await run(`gh api ${q(`repos/${repo}`)} --jq .visibility`, novaHome(), { timeoutMs: 30_000 });
  const v = r.stdout.trim();
  if (r.code !== 0 || (v !== 'public' && v !== 'private' && v !== 'internal')) throw new Error(`GitHub didn't say whether ${repo} is public: ${tail((r.stderr || r.stdout).trim(), 200)}`);
  return v;
}
