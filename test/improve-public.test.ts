// Nova improving itself when its own repository isn't private. Owner chose to pause nightly fixes for a public repo: GitHub's
// answer is read at the moment of use, with no cache and no setting, so the rule holds as soon as the repository goes public.
// A private repository behaves as it always did. Run now and Resume are the owner's word, and even then nothing merges by itself.
import { test } from 'node:test';
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { githubLikeRepo } from './outside-fixture.ts';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-improve-public-'));
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { SELF_CHECKS, SELF_ORDER } = await import('../src/improve.ts');
const { repoVisibility } = await import('../src/git.ts');

type Answer = 'public' | 'private' | 'internal' | 'none';
/** A Nova whose own repository GitHub describes as `answer` says, its improve row running, and something gone wrong to fix. */
function world(answer: Answer) {
  const h = new Harness(parseConfig({ novaAccount: 'p', accounts: { p: { label: 'P' } }, improve: { weeklyUsd: 250 }, projects: { nova: { path: githubLikeRepo('owner/nova'), repo: 'owner/nova', accounts: ['p'] } } }), new Store(':memory:'));
  (h as any).tick = async () => {};
  (h as any).startTask = async () => 0;
  (h as any).overlapsFor = async () => [];
  h.improve.root = mkdtempSync(join(tmpdir(), 'nova-improve-public-root-'));
  h.store.setKv('improve-research-at', String(Date.now()));
  const state = { answer, asked: [] as string[], practice: 0, orders: [] as unknown[][] };
  h.improve.visibility = async repo => { state.asked.push(repo); if (state.answer === 'none') throw new Error("GitHub didn't answer"); return state.answer; };
  (h.practice as any).once = async () => { state.practice++; return null; };
  (h.pulls as any).orderMerge = async (...a: unknown[]) => { state.orders.push(a); return {}; };
  h.improve.files = async () => ['src/notes.ts'];
  const row = () => h.automations.list().find(a => a.kind === 'improve')!;
  h.automations.setPaused(row().id, false);
  const objectives = () => h.store.all('SELECT id FROM objectives').length;
  const owner = () => h.store.all<{ text: string }>("SELECT text FROM chat WHERE who = 'watcher' ORDER BY id").map(c => c.text);
  const wrong = () => h.store.event('agent-error', 'Claude Code exited with code 1');
  const land = async (pr: number) => {
    const r = h.store.run("INSERT INTO objectives (at, project, base, account, lead, title, objective, done_when, status, self) VALUES (?, 'nova', 'main', 'p', 'nova', 'Check', 'x', '[]', 'started', 1)", Date.now());
    const job = h.store.createJob({ project: 'nova', account: 'p', lead: 'nova', title: 'Check', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert', objectiveId: Number(r.lastInsertRowid) });
    await h.improve.land(h.store.job(job)!, pr, '/wt', 'origin/main', 'abc', SELF_CHECKS.map(c => ({ ...c, passed: true, output: '' })));
    h.store.run("UPDATE objectives SET status = 'merged' WHERE id = ?", Number(r.lastInsertRowid));
  };
  return { h, state, row, objectives, owner, wrong, land };
}

for (const answer of ['public', 'internal'] as const) {
  test(`not private (${answer}): check(false) starts 0 objectives and 0 practice runs, the row pauses, and the owner gets 1 line; a second run adds 0 lines`, async () => {
    const w = world(answer);
    w.wrong();
    const r = await w.h.improve.check(false);
    assert.equal(r.started, null);
    assert.match(r.note, /isn't private/);
    assert.deepEqual(w.state.asked, ['owner/nova'], "GitHub's answer for its current repo");
    assert.deepEqual([w.objectives(), w.state.practice], [0, 0]);
    assert.equal(w.row().paused, 1);
    assert.equal(w.owner().length, 1);
    assert.match(w.owner()[0], /^Nova improving itself: its repository on GitHub isn't private now, so it paused its nightly checks on itself\. Resume them in Settings → Automations if you want them: their fixes then wait for your merge\.$/);
    assert.ok(w.h.store.all<{ text: string }>("SELECT text FROM chat WHERE who = 'watcher'").length === 1);
    const again = await w.h.improve.check(false);
    assert.equal(again.started, null);
    assert.deepEqual([w.objectives(), w.state.practice, w.owner().length], [0, 0, 1]);
    // research, backlog and a quiet night's practice stop too: it never gets that far
    assert.equal(w.h.store.getKv('improve-since'), undefined);
  });
}

test('after Resume: check(false) starts its check, and land() records 0 merge orders, with the reason told once', async () => {
  const w = world('public');
  await w.h.improve.check(false);
  assert.equal(w.row().paused, 1);
  // the owner's Resume is their word
  w.h.automations.setPaused(w.row().id, false);
  w.wrong();
  const r = await w.h.improve.check(false);
  assert.ok(r.started, r.note);
  assert.equal(w.row().paused, 0, 'it stays resumed');
  assert.equal(w.owner().length, 1, 'no second notice');
  await w.land(81);
  await w.land(81);
  assert.deepEqual(w.state.orders, [], '0 merge orders');
  assert.equal(w.owner().length, 2);
  assert.equal(w.owner()[1], "Nova improving itself: its fix #81 waits for your merge: Nova's repository on GitHub isn't private, so nothing of its own merges by itself. Read it on GitHub, then merge it or close it.");
});

test("Run now on a repository that isn't private: it starts as it does today, asks nothing first, and land() records 0 merge orders", async () => {
  const w = world('public');
  const r = await w.h.improve.check(true);
  assert.ok(r.started, r.note);
  assert.deepEqual(w.state.asked, [], 'Run now is the owner\'s word');
  assert.equal(w.row().paused, 0, 'and pauses nothing');
  assert.deepEqual(w.owner(), []);
  await w.land(82);
  assert.deepEqual(w.state.orders, []);
  assert.match(w.owner()[0], /its fix #82 waits for your merge: Nova's repository on GitHub isn't private/);
});

test('a check that started before the repository went public: land() records 0 merge orders', async () => {
  const w = world('private');
  w.wrong();
  assert.ok((await w.h.improve.check(false)).started);
  w.state.answer = 'public';
  await w.land(83);
  assert.deepEqual(w.state.orders, []);
  assert.equal(w.row().paused, 0, 'land pauses nothing: the next run does');
  assert.equal(w.state.asked.at(-1), 'owner/nova', 'read again at that moment, not kept');
});

test("no answer: check(false) starts 0 objectives, the row stays running, the owner gets 0 lines, and the run's note says why; land() records 0 merge orders", async () => {
  const w = world('none');
  w.wrong();
  const r = await w.h.improve.check(false);
  assert.equal(r.started, null);
  assert.match(r.note, /GitHub gave no answer/);
  assert.deepEqual([w.objectives(), w.state.practice, w.row().paused, w.owner().length], [0, 0, 0, 0]);
  // the run's note, in Settings → Automations
  const run = await w.h.automations.run(w.row().id, 'schedule');
  assert.equal(run.status, 'skipped');
  assert.match(run.note ?? '', /GitHub gave no answer/);
  // it tries again at the next run: an answer brings it back as if nothing happened
  w.state.answer = 'private';
  assert.ok((await w.h.improve.check(false)).started);
  w.state.answer = 'none';
  await w.land(84);
  assert.deepEqual(w.state.orders, []);
  assert.equal(w.owner().length, 1);
  assert.match(w.owner()[0], /its fix #84 waits for your merge: GitHub gave no answer on whether Nova's repository is private\./);
  // a project with no repository to ask about is no answer too
  const none = world('private');
  (none.h as any).upstream = async () => { throw new Error('no remote'); };
  assert.match((await none.h.improve.check(false)).note, /GitHub gave no answer/);
  assert.deepEqual(none.state.asked, []);
});

test('private: check(false) starts as it does today, and land() records 1 merge order, with no word to the owner', async () => {
  const w = world('private');
  w.wrong();
  const r = await w.h.improve.check(false);
  assert.ok(r.started, r.note);
  assert.equal(w.row().paused, 0);
  assert.deepEqual(w.owner(), []);
  await w.land(85);
  assert.deepEqual(w.state.orders.map(o => [o[0], o[1], o[3]]), [['nova', 85, SELF_ORDER]]);
  assert.deepEqual(w.owner(), []);
  // what else waits for the owner's merge says its own reason, as today
  w.h.improve.files = async () => ['src/policy.ts'];
  await w.land(86);
  assert.equal(w.state.orders.length, 1);
  assert.match(w.owner()[0], /its fix #86 waits for your merge: it changes safety code \(src\/policy\.ts\)/);
});

test("the read itself: GitHub's visibility by its own words, and anything else throws, so no answer never reads as private", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nova-improve-public-gh-'));
  writeFileSync(join(dir, '.zshenv'), `gh() { print -r -- "$*" >> '${join(dir, 'calls')}'; cat '${join(dir, 'answer')}'; return $(cat '${join(dir, 'code')}'); }\n`);
  process.env.ZDOTDIR = dir;
  const answer = (text: string, code = 0) => { writeFileSync(join(dir, 'answer'), text); writeFileSync(join(dir, 'code'), String(code)); };
  try {
    for (const v of ['public', 'private', 'internal'] as const) { answer(`${v}\n`); assert.equal(await repoVisibility('owner/nova'), v); }
    assert.match(readFileSync(join(dir, 'calls'), 'utf8'), /^api repos\/owner\/nova --jq \.visibility$/m);
    for (const [text, code] of [['', 0], ['null\n', 0], ['PRIVATE\n', 0], ['{"message":"Not Found"}', 1], ['private\n', 1]] as const) {
      answer(text, code);
      await assert.rejects(repoVisibility('owner/nova'), /GitHub didn't say whether owner\/nova is public/, `${text} ${code}`);
    }
  } finally { delete process.env.ZDOTDIR; }
});

test("the words: improve.ts's header and the Improving yourself part of Nova's card say it", () => {
  const code = readFileSync(new URL('../src/improve.ts', import.meta.url), 'utf8'), card = readFileSync(new URL('../roles/nova.md', import.meta.url), 'utf8');
  assert.match(code.split('\nimport ')[0], /isn't private/);
  assert.match(card, /^Improving yourself on a repository that isn't private: .*\{\{owner\}\}'s Resume or Run now .* waits for their merge\.$/m);
});
