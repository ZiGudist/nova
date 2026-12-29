// The north star: how Nova's pull requests land against the owner's own on each project, over 30 days, from GitHub at
// most once a day, and how its tasks were proved, from its own records. Both reach the brief and the state the pages read.
import { test } from 'node:test';
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-northstar-'));
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { landingOf, sideLine } = await import('../src/northstar.ts');
const { briefFacts } = await import('../src/automations.ts');

const harness = () => {
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: { orbit_app: { label: 'Sample Client', path: '/x', repo: 'owner/orbit', accounts: ['personal'] }, local: { path: '/y', accounts: ['personal'] } } }), new Store(':memory:'));
  (h as any).tick = async () => {};
  return h;
};

test("Nova's side is its nova/ branches, the owner's is every other; merged counts against what was opened", () => {
  const prs = [
    ...Array(6).fill({ head: 'nova/32-x', state: 'MERGED' }), ...Array(3).fill({ head: 'nova/40-y', state: 'CLOSED' }),
    ...Array(74).fill({ head: 'sam/n1-reads', state: 'MERGED' }), ...Array(2).fill({ head: 'sam/fix', state: 'CLOSED' }), { head: 'sam-docs', state: 'OPEN' },
  ];
  const l = landingOf(prs, 1);
  assert.deepEqual([l.nova, l.own], [{ opened: 9, merged: 6, closed: 3 }, { opened: 77, merged: 74, closed: 2 }]);
  assert.equal(sideLine(l.nova), '6 of 9 merged (67%)');
  assert.equal(sideLine(l.own), '74 of 77 merged (96%), 1 open');
});

test('GitHub is read at most once a day per project with a repository; the brief and the pages get the reading and the proof', async () => {
  const h = harness();
  const asked: string[] = [];
  h.northStar.list = async (repo, since) => { asked.push(`${repo} since ${since}`); return [{ head: 'nova/1-a', state: 'MERGED' }, { head: 'nova/2-b', state: 'CLOSED' }, { head: 'sam/c', state: 'MERGED' }]; };
  const now = Date.now();
  await h.northStar.refreshAll(now);
  await h.northStar.refreshAll(now + 3600_000);
  assert.equal(asked.length, 1, 'once: the project without a repository is skipped, and the reading is kept for a day');
  assert.match(asked[0], /^owner\/orbit since \d{4}-\d{2}-\d{2}$/);
  await h.northStar.refreshAll(now + 25 * 3600_000);
  assert.equal(asked.length, 2, 'a day later, again');
  // a task that opened a pull request, proved with the critic's read and a check its base fails by itself
  const job = h.store.createJob({ project: 'orbit_app', account: 'personal', lead: 'nova', title: 'T', brief: { goal: 'g', done_when: ['a', 'b'] }, kind: 'expert' });
  h.store.addStep(job, { key: 'expert', title: 'T', role: 'expert', brief: 'x' });
  const step = h.store.steps(job)[0];
  h.store.updateStep(step.id, { status: 'done', report: JSON.stringify({ status: 'done', summary: 's', checks: [], done_when: [{ point: 'a', met: true, evidence: 'x' }, { point: 'b', met: false, evidence: '', note: 'later' }] }) });
  // read 1 ran the app and sent it back; read 2 couldn't run it (a port someone else held) and passed the fix
  h.store.updateJob(job, { status: 'done', phase: 'done', pr_url: 'https://github.com/owner/orbit/pull/9', review: JSON.stringify({ critic: { verdict: 'pass', sentBack: true, reads: 2, app: { state: 'could_not_run' }, first: { verdict: 'fix', app: { state: 'ran' } } }, checks: [{ command: 'pnpm test', skipped: 'already fails on dev at abc1234, before this task: not its to fix' }] }) });
  assert.deepEqual(h.northStar.proof('orbit_app'), { tasks: 1, points: 2, met: 1, criticRead: 1, criticReads: 2, criticBack: 1, criticRan: 1, baseRed: 1 });
  assert.match(briefFacts(h, 0), /How Nova's work lands: \n- Sample Client, last 30 days: Nova's pull requests 1 of 2 merged \(50%\); yours 1 of 1 merged \(100%\)\. 1 task proved 1 of 2 "done when" points; the critic read 1 in 2 reads, sent 1 back and ran the app in 1 read; 1 found a check its base fails by itself\./);
  // a task read once, from before the loop, that ran no app; and one whose only read couldn't run
  const more = (review: unknown) => {
    const j = h.store.createJob({ project: 'orbit_app', account: 'personal', lead: 'nova', title: 'T', brief: { goal: 'g', done_when: ['a'] }, kind: 'expert' });
    h.store.updateJob(j, { status: 'done', phase: 'done', pr_url: `https://github.com/owner/orbit/pull/${j}`, review: JSON.stringify(review) });
  };
  more({ critic: { verdict: 'pass', sentBack: false } });
  more({ critic: { verdict: 'none', sentBack: false, reads: 1, app: { state: 'could_not_run' } } });
  assert.deepEqual(h.northStar.proof('orbit_app'), { tasks: 3, points: 4, met: 1, criticRead: 2, criticReads: 3, criticBack: 1, criticRan: 1, baseRed: 1 });
});
