import { test } from 'node:test';
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-test-'));

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();

function harness() {
  const root = mkdtempSync(join(tmpdir(), 'nova-gh-repo-'));
  sh('git init -q --bare -b main origin.git', root);
  sh('git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh(`git config user.email t@example.com && git config user.name Test && git config 'url.${root}/origin.git.insteadOf' https://github.com/owner/name.git && git remote set-url origin https://github.com/owner/name.git`, project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: { demo: { path: project, repo: 'owner/name', accounts: ['personal'] } } }), new Store(':memory:'));
  (h as any).tick = async () => {};
  return h;
}

const fakePr = (over: Record<string, unknown> = {}) => ({
  number: 7, title: 'Feature', url: 'https://github.com/owner/name/pull/7', author: 'me', draft: false, createdAt: '', updatedAt: new Date().toISOString(),
  base: 'main', head: 'feat/pr', headOid: 'h1', fork: false, mergeable: 'MERGEABLE', mergeState: 'CLEAN', review: null, checks: 'success', failing: [], checkCount: 1,
  checkList: [{ name: 'tests', state: 'success' }], files: ['a.txt'], additions: 1, deletions: 0, changedFiles: 1, ours: true, nova: false, jobId: null, behindBy: 0, state: 'OPEN', ...over,
}) as any;
const read = (open: unknown[], baseOid = 'b1') => ({ project: 'demo', repo: 'owner/name', base: 'main', viewer: 'me', mergeMethod: 'MERGE' as const, baseOid, baseChecks: [], open: open as any, recent: [], at: Date.now() });

/** GitHub as the pulls code reads it, with the merges, the updates and the commit checks it was asked for. */
function github(h: any) {
  const seen = { merges: [] as unknown[][], updates: 0, looked: [] as string[] };
  let pr = fakePr({ checks: 'pending', checkList: [{ name: 'tests', state: 'pending' }] });
  h.pulls.refresh = async () => [];
  h.pulls.fetchOne = async () => ({ ...pr, state: 'OPEN' });
  h.pulls.merge = async (...a: unknown[]) => { seen.merges.push(a); return 'ok'; };
  // the real updateBranch runs, with GitHub's own PUT the only thing faked
  (h.pulls as any).repoOf = async () => 'owner/name';
  const real = h.pulls.updateBranch.bind(h.pulls);
  h.pulls.updateBranch = async (...a: [string, number, string, string]) => {
    const before = h.store.all("SELECT id FROM chat WHERE text LIKE 'Updating pull request%'").length;
    const out = await real(...a).catch(() => null);
    if (h.store.all("SELECT id FROM chat WHERE text LIKE 'Updating pull request%'").length > before) seen.updates++;
    return out;
  };
  (h.pulls as any).cache.set('demo', read([]));
  // GitHub's update commit u1 merges main (b1) into h1, signed by GitHub; x9 is someone's push
  h.pulls.isBaseUpdate = async (_repo: string, sha: string, from: string, base: string) => { seen.looked.push(sha); return sha === 'u1' && from === 'h1' && base === 'b1'; };
  return { seen, set: (over: Record<string, unknown>) => { pr = fakePr(over); return pr; } };
}

const said = (h: any) => h.store.all("SELECT text FROM chat ORDER BY id").map((c: { text: string }) => c.text) as string[];
const order = (h: any, id: number) => ({ ...h.store.get('SELECT status, head FROM merge_orders WHERE id = ?', id) }) as { status: string; head: string };

// gh's PUT is the one call to GitHub left, and it never leaves this test: Nova's shells are zsh, which reads ZDOTDIR's
// .zshenv first, where gh answers as GitHub does for an update it took or had no need of (422)
process.env.ZDOTDIR = mkdtempSync(join(tmpdir(), 'nova-fake-gh-'));
writeFileSync(join(process.env.ZDOTDIR, '.zshenv'), 'gh() { echo "HTTP 422: expected_head_sha" >&2; return 1; }\n');

test("a standing order on Nova's pull request that GitHub wants up to date updates it once and follows GitHub's update, instead of failing", async () => {
  const h = harness();
  const gh = github(h);
  gh.set({ nova: true, head: 'nova/3-code-blocks' });
  const o = await h.pulls.orderMerge('demo', 7, [], 'merge 7 when it is green', null, 'demo/watcher');

  // behind main, in a repository that wants branches up to date: no merge GitHub would refuse, one update instead
  const behind = gh.set({ nova: true, headOid: 'h1', mergeState: 'BEHIND', checks: 'success' });
  await h.pulls.advanceOrders(read([behind]));
  await h.pulls.advanceOrders(read([behind]));
  assert.deepEqual(gh.seen.merges, [], 'no merge while it is behind');
  assert.equal(gh.seen.updates, 1, 'one update, however many reads see it behind');
  assert.match(said(h).at(-1)!, /^Updating pull request #7 "Feature" from main, as your standing order asked\. Its checks run again\.$/);
  assert.equal(order(h, o.id).status, 'waiting');
  // the keep-current watcher, in the same read, adds no second update
  assert.match(await h.pulls.updateBranch('demo', 7, 'h1', 'Nova'), /already being brought up to date/);

  // GitHub's update lands: the order follows it to u1 and waits for the checks there
  await h.pulls.advanceOrders(read([gh.set({ nova: true, headOid: 'u1', checks: 'pending', checkList: [{ name: 'tests', state: 'pending' }] })]));
  assert.deepEqual(order(h, o.id), { status: 'waiting', head: 'u1' });
  assert.ok(!said(h).some(t => /Couldn't merge|Stopped waiting/.test(t)), said(h).join('\n'));
  await h.pulls.advanceOrders(read([gh.set({ nova: true, headOid: 'u1' })]));
  assert.deepEqual(gh.seen.merges, [['demo', 7, 'u1', 'Owner, through their standing order', [], 'watcher']], 'merged at the updated commit');
  assert.equal(order(h, o.id).status, 'merged');
});

test("a new head Nova didn't ask GitHub for still stops the order, without asking GitHub anything", async () => {
  const h = harness();
  const gh = github(h);
  const o = await h.pulls.orderMerge('demo', 7, [], 'merge it when green', null, 'demo/watcher');
  await h.pulls.advanceOrders(read([gh.set({ headOid: 'x9' })]));
  assert.equal(order(h, o.id).status, 'cancelled');
  assert.match(said(h).at(-1)!, /it has new commits since you asked \(h1 became x9\)/);
  assert.deepEqual(gh.seen.looked, [], 'no update was asked for, so no commit is looked up');

  // asked for, but what arrived is not GitHub's merge of the base into h1: it stops too
  const behind = gh.set({ nova: true, headOid: 'h1', mergeState: 'BEHIND' });
  const again = await h.pulls.orderMerge('demo', 7, [], 'merge it when green', null, 'demo/watcher');
  await h.pulls.advanceOrders(read([behind]));
  await h.pulls.advanceOrders(read([gh.set({ nova: true, headOid: 'x9' })]));
  assert.deepEqual(gh.seen.looked, ['x9']);
  assert.equal(order(h, again.id).status, 'cancelled');
});

test("on Owner's own pull request the order never updates his branch: it says once that it waits for his Update click, then follows it", async () => {
  const h = harness();
  const gh = github(h);
  const o = await h.pulls.orderMerge('demo', 7, [], 'merge 7 when it is green', null, 'demo/watcher');
  const behind = gh.set({ headOid: 'h1', mergeState: 'BEHIND' });
  await h.pulls.advanceOrders(read([behind]));
  await h.pulls.advanceOrders(read([behind]));
  assert.equal(gh.seen.updates, 0, 'his branch is his to update');
  assert.deepEqual(gh.seen.merges, []);
  const told = said(h).filter(t => /is behind main/.test(t));
  assert.equal(told.length, 1, 'told once, however many reads see it behind');
  assert.match(told[0], /Press "Update from main" on its card, and I'll merge it once its checks pass on the update\.$/);
  assert.equal(order(h, o.id).status, 'waiting');

  // his click asks GitHub for the update; the order follows GitHub's commit and merges once green
  await h.pulls.updateBranch('demo', 7, 'h1', 'Owner');
  assert.equal(gh.seen.updates, 1);
  await h.pulls.advanceOrders(read([gh.set({ headOid: 'u1' })]));
  assert.deepEqual(gh.seen.merges, [['demo', 7, 'u1', 'Owner, through their standing order', [], 'watcher']]);
});
