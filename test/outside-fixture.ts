// What the tests on outside pull requests share: a pull request and a review as GitHub's GraphQL describes them, with their
// shapes read from a real public repository (home-assistant/core #147591 and #151436, with invented logins), and a gh that
// never leaves the test. Nova's shells are zsh, which reads ZDOTDIR's .zshenv first, where gh is a function that runs a
// script answering from a state file as GitHub would, and logging every call.
import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();

/** A checkout whose origin says github.com/owner/name but goes to a local bare repository, so nothing reaches GitHub. */
export function githubLikeRepo(name = 'owner/name') {
  const root = mkdtempSync(join(tmpdir(), 'nova-outside-repo-'));
  sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh(`git config user.email t@example.com && git config user.name Test && git config 'url.${root}/origin.git.insteadOf' https://github.com/${name}.git && git remote set-url origin https://github.com/${name}.git`, project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  return project;
}

/** A review node, as `latestReviews` and `latestOpinionatedReviews` give it. */
export const review = (id: string, login: string, type: 'User' | 'Bot', association: string, state: string, submittedAt: string) =>
  ({ id, author: { __typename: type, login }, authorAssociation: association, state, submittedAt });

/** A check as GitHub's rollup lists it, failing unless told otherwise. */
export const check = (name: string, over: Record<string, unknown> = {}) => ({ __typename: 'CheckRun', name, status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: `https://ci.example/${name}`, title: 'it failed the same way', ...over });

export interface NodeOver {
  login?: string | null; type?: 'User' | 'Bot'; association?: string; fork?: boolean; head?: string; oid?: string; title?: string; files?: string[]; decision?: string | null;
  latest?: unknown[]; opinionated?: unknown[]; checks?: unknown[]; rollup?: string; state?: string; mergedAt?: string; createdAt?: string; base?: string;
}
/** A pull request as GitHub's GraphQL describes it. By default it is the viewer `me`'s, on a branch of the repository. */
export function node(n: number, o: NodeOver = {}) {
  const files = o.files ?? ['a.txt'], at = new Date().toISOString();
  const checks = o.checks ?? [];
  return {
    number: n, title: o.title ?? `Change ${n}`, url: `https://github.com/owner/name/pull/${n}`, state: o.state ?? 'OPEN', isDraft: false, createdAt: o.createdAt ?? at, updatedAt: at, mergedAt: o.mergedAt ?? null, closedAt: o.mergedAt ?? null,
    author: o.login === null ? null : { __typename: o.type ?? 'User', login: o.login ?? 'me' }, authorAssociation: o.association ?? (o.login && o.login !== 'me' ? 'CONTRIBUTOR' : 'OWNER'),
    baseRefName: o.base ?? 'main', headRefName: o.head ?? `nova/${n}-x`, headRefOid: o.oid ?? `h${n}`, isCrossRepository: !!o.fork, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
    reviewDecision: o.decision ?? null, latestReviews: { nodes: o.latest ?? [] }, latestOpinionatedReviews: { nodes: o.opinionated ?? [] },
    additions: 1, deletions: 0, changedFiles: files.length, files: { nodes: files.map(path => ({ path })) },
    commits: { nodes: [{ commit: { statusCheckRollup: checks.length ? { state: o.rollup ?? 'FAILURE', contexts: { nodes: checks } } : null } }] },
  };
}

/** The gh this test file runs: `set` says what GitHub knows, `calls` what Nova asked. Call once, at the top of a test file. */
export function standInGh() {
  const dir = mkdtempSync(join(tmpdir(), 'nova-outside-gh-'));
  const STATE = join(dir, 'state.json'), LOG = join(dir, 'calls.log');
  // the answer goes out by letting the process end: process.exit would cut a long one short on a pipe
  writeFileSync(join(dir, 'gh.mjs'), `
import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(process.env.OUTSIDE_GH_LOG, JSON.stringify(args) + '\\n');
const s = JSON.parse(readFileSync(process.env.OUTSIDE_GH_STATE, 'utf8'));
const val = name => { for (let i = 0; i < args.length - 1; i++) if (/^-[fF]$/.test(args[i]) && args[i + 1].startsWith(name + '=')) return args[i + 1].slice(name.length + 1); return null; };
const fail = why => { process.stderr.write(why); process.exitCode = 1; return ''; };
function answer() {
  if (s.down) return fail('gh: HTTP 503');
  if (args[0] === 'api' && args[1] === 'graphql') {
    const query = val('query') || '';
    if (query.includes('reviewThreads')) return { data: { repository: { pullRequest: { reviewThreads: { nodes: s.threads || [] } } } } };
    if (query.includes('node(id:$id)')) return s.textDown ? fail('gh: HTTP 502') : { data: { node: (s.texts || {})[val('id')] ?? null } };
    if (query.includes('pullRequest(number:$n)')) return { data: { repository: { pullRequest: (s.prs || []).find(p => String(p.number) === val('n')) ?? null } } };
    if (query.includes(':pullRequest(number:')) {
      if (s.reviewsDown) return fail('gh: HTTP 502');
      const asked = [...query.matchAll(/pr(\\d+):pullRequest/g)].map(m => Number(m[1]));
      return { data: { repository: Object.fromEntries(asked.map(n => { const p = (s.prs || []).find(x => x.number === n); return ['pr' + n, p ? { latestReviews: p.latestReviews, latestOpinionatedReviews: p.latestOpinionatedReviews } : null]; })) } };
    }
    return { data: { viewer: { login: s.viewer ?? 'me' }, repository: { viewerDefaultMergeMethod: 'MERGE', baseRef: { target: { oid: 'b'.repeat(40), statusCheckRollup: null } },
      open: { nodes: (s.prs || []).filter(p => p.state === 'OPEN').map(({ latestReviews, latestOpinionatedReviews, ...p }) => p) }, recent: { nodes: (s.prs || []).filter(p => p.state !== 'OPEN') } } } };
  }
  if (args[0] === 'api' && /\\/compare\\//.test(args[1])) return '0';
  return fail('stand-in gh: no answer for ' + args.join(' '));
}
const a = answer();
process.stdout.write(typeof a === 'string' ? a : JSON.stringify(a));
`);
  writeFileSync(join(dir, '.zshenv'), `gh() { '${process.execPath}' '${join(dir, 'gh.mjs')}' "$@"; }\n`);
  process.env.ZDOTDIR = dir;
  process.env.OUTSIDE_GH_STATE = STATE;
  process.env.OUTSIDE_GH_LOG = LOG;
  writeFileSync(LOG, '');
  const gh = {
    set(s: Record<string, unknown>) { writeFileSync(STATE, JSON.stringify(s)); },
    calls(): string[][] { return readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); },
    /** The GraphQL documents Nova sent. */
    queries(): string[] { return gh.calls().flatMap(a => a.filter(x => x.startsWith('query=')).map(x => x.slice(6))); },
    /** The pull requests whose review lists Nova asked for, by read. */
    reviewsAsked(): number[][] { return gh.queries().filter(q => q.includes(':pullRequest(number:')).map(q => [...q.matchAll(/pr(\d+):pullRequest/g)].map(m => Number(m[1]))); },
    /** The review ids whose text Nova asked for. */
    textsAsked(): string[] { return gh.calls().filter(a => a.some(x => x.startsWith('query=') && x.includes('node(id:$id)'))).flatMap(a => a.filter(x => x.startsWith('id=')).map(x => x.slice(3))); },
  };
  gh.set({});
  return gh;
}
