import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'nova-auto-test-'));
process.env.NOVA_HOME = home;

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { nextSlot, lastSlot, zonedInstant } = await import('../src/automations.ts');

const ZONE = 'Europe/Athens';
const at = (iso: string) => Date.parse(iso);

function harness() {
  const h = new Harness(parseConfig({ timeZone: ZONE, novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: {} }), new Store(':memory:'));
  const runs: unknown[] = [];
  let result: unknown = { cards: [] };
  h.automations.runAgent = async spec => { runs.push(spec); return { sessionId: 's1', text: '', structured: result, isError: false, usageLimited: false, costUsd: 0.25 }; };
  return { h, runs, give: (r: unknown) => { result = r; } };
}
const card = (title: string, url: string, extra: Record<string, unknown> = {}) => ({ title, category: 'claude-code tip', summary: 's', body: 'b', why_it_matters: 'w', links: [{ url, label: 'l' }], source: 'HN', ...extra });

test('slots are wall-clock times in their zone, across both of 2026\'s summer-time changes', () => {
  // summer time ended early on 25 October 2026: 12:00 was 09:00 UTC the day before, 10:00 UTC that day
  assert.equal(zonedInstant(ZONE, 2026, 10, 24, 12, 0), at('2026-10-24T09:00:00Z'));
  assert.equal(zonedInstant(ZONE, 2026, 10, 25, 12, 0), at('2026-10-25T10:00:00Z'));
  const times = ['12:00', '20:00'];
  assert.equal(nextSlot(times, ZONE, at('2026-10-24T10:00:00Z')), at('2026-10-24T17:00:00Z'), '20:00 in summer time');
  assert.equal(nextSlot(times, ZONE, at('2026-10-24T17:30:00Z')), at('2026-10-25T10:00:00Z'), 'the next noon, in winter time');
  assert.equal(lastSlot(times, ZONE, at('2026-10-25T09:59:00Z')), at('2026-10-24T17:00:00Z'));
  // and it began on 29 March: 20:00 on the 28th was 18:00 UTC, noon on the 29th 09:00 UTC
  assert.equal(nextSlot(times, ZONE, at('2026-03-28T12:00:00Z')), at('2026-03-28T18:00:00Z'));
  assert.equal(nextSlot(times, ZONE, at('2026-03-28T18:00:00Z')), at('2026-03-29T09:00:00Z'));
});

test('a missed slot runs once when Nova is back, never a backlog, never twice', async () => {
  const { h, runs, give } = harness();
  give({ cards: [card('One', 'https://a.example/1')] });
  const digest = h.automations.list().find(a => a.kind === 'digest')!;
  // Nova was off from Saturday 11:00 to Sunday 21:00 in its zone, across the change: four slots passed, only the latest runs
  h.store.run('UPDATE automations SET paused = 0, last_slot = ?, created_at = ? WHERE id = ?', at('2026-10-23T17:00:00Z'), at('2026-10-01T00:00:00Z'), digest.id);
  const back = at('2026-10-25T19:00:00Z');
  await h.automations.tick(back);
  await h.automations.tick(back + 60_000);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(runs.length, 1);
  assert.deepEqual([(runs[0] as any).role.name, (runs[0] as any).readRoots], ['scout', []], 'the scout reads nothing on this Mac beyond its own folder');
  const [run] = h.automations.runs();
  assert.equal(run.trigger, 'catch-up');
  assert.equal(run.slot, at('2026-10-25T18:00:00Z'), 'Sunday 20:00, the latest slot');
  assert.equal(run.status, 'done');
  assert.equal(run.cost, 0.25);
  assert.equal(h.automations.get(digest.id)!.last_slot, at('2026-10-25T18:00:00Z'));
  await h.automations.tick(at('2026-10-26T09:00:00Z'));
  assert.equal(runs.length, 1, 'nothing more until the next slot');
  await h.automations.tick(at('2026-10-26T10:00:30Z'));
  await new Promise(r => setTimeout(r, 20));
  assert.equal(runs.length, 2, 'Monday noon runs on schedule');
  assert.equal(h.automations.runs()[0].trigger, 'schedule');
});

test('a new edition archives the last one but keeps saved cards, and drops stories already covered', async () => {
  const { h, give } = harness();
  const digest = h.automations.list().find(a => a.kind === 'digest')!;
  give({ cards: [card('Hooks tip', 'https://x.example/hooks'), card('GSAP trick', 'https://x.example/gsap'), card('Dup in the same edition', 'https://x.example/hooks/')] });
  await h.automations.run(digest.id, 'manual');
  const first = h.automations.news('current');
  assert.deepEqual(first.map(c => c.title), ['Hooks tip', 'GSAP trick'], 'the same link twice is one story');
  h.automations.save(first[1].id, true);

  give({ cards: [card('Hooks tip, again', 'https://x.example/hooks#again'), card('New MCP server', 'https://y.example/mcp')] });
  const run2 = await h.automations.run(digest.id, 'manual');
  assert.equal(run2.card_count, 1, 'an already covered link is dropped');
  assert.deepEqual(h.automations.news('current').map(c => c.title), ['New MCP server']);
  assert.deepEqual(h.automations.news('saved').map(c => c.title), ['GSAP trick'], 'read later survives the new edition');
  assert.deepEqual(h.automations.news('archive').map(c => c.title), ['Hooks tip']);
  assert.deepEqual(h.automations.news('archive', 'hook').map(c => c.title), ['Hooks tip'], 'past editions are searchable');

  h.automations.read(h.automations.news('saved')[0].id);
  assert.equal(h.automations.news('saved').length, 0, 'reading a saved card lets it go');
  assert.equal(h.automations.news('archive').length, 2);

  give({ cards: [] });
  await h.automations.run(digest.id, 'manual');
  assert.deepEqual(h.automations.news('current').map(c => c.title), ['New MCP server'], 'an empty run leaves the edition as it is');
  assert.equal(h.automations.summary().edition?.card_count, 1);
});

test('a run is skipped with its reason when the account has no room, and a message goes to Nova', async () => {
  const { h, runs, give } = harness();
  const custom = h.automations.create({ name: 'Round-up', prompt: 'Summarise what changed on GitHub', times: '08:00, 18:30', output: 'message' });
  assert.deepEqual(h.automations.times(custom), ['08:00', '18:30']);
  assert.throws(() => h.automations.create({ name: 'x', prompt: 'y', times: '25:00' }), /one to six times/);

  h.accounts.save('personal', { fiveHour: 0.2, sevenDay: 0.3, fiveHourResets: null, sevenDayResets: null, status: 'rejected', at: Date.now() });
  const skipped = await h.automations.run(custom.id, 'manual');
  assert.equal(skipped.status, 'skipped');
  assert.match(skipped.note!, /usage limit/);
  assert.equal(runs.length, 0);

  h.accounts.save('personal', { fiveHour: 0.2, sevenDay: 0.3, fiveHourResets: null, sevenDayResets: null, status: 'allowed', at: Date.now() });
  give({ subject: '3 PRs need you', message: 'Two are green, one conflicts.' });
  const done = await h.automations.run(custom.id, 'manual');
  assert.equal(done.status, 'done');
  const [mail] = h.mail.unread('nova');
  assert.equal(mail.subject, 'Round-up: 3 PRs need you');
  assert.equal(mail.kind, 'research');

  assert.throws(() => h.automations.remove(h.automations.list().find(a => a.kind === 'digest')!.id), /newsletter stays/);
  h.automations.remove(custom.id);
  assert.deepEqual(h.automations.list().map(a => a.kind), ['digest', 'brief', 'improve', 'evaluate'], "the newsletter, the brief, Nova's look at itself and its evaluation stay");
});

test('a run due within half an hour counts as Nova being busy', () => {
  const { h } = harness();
  const digest = h.automations.list().find(a => a.kind === 'digest')!;
  h.automations.setPaused(digest.id, false);
  assert.equal(h.automations.soon(at('2026-10-31T09:45:00Z')), true, '11:45 in its zone, noon is near');
  assert.equal(h.automations.soon(at('2026-10-31T07:00:00Z')), false, '09:00 in its zone');
  h.automations.setPaused(digest.id, true);
  assert.equal(h.automations.soon(at('2026-10-31T09:45:00Z')), false, 'paused: nothing is due');
});

test("Nova's brief is seeded at 09:00 and 21:00 in the owner's zone, edited like the others, and never removed", async () => {
  const { h, runs } = harness();
  const b = h.automations.list().find(a => a.kind === 'brief')!;
  assert.deepEqual([b.name, h.automations.times(b), b.tz, b.output, b.paused], ["Nova's brief", ['09:00', '21:00'], ZONE, 'message', 1]);
  assert.match(b.prompt, /what needs them \(ranked, the most urgent first\)/);
  h.automations.setPaused(b.id, false); b.paused = 0;
  assert.equal(h.automations.next(b, at('2026-10-31T06:00:00Z')), at('2026-10-31T07:00:00Z'), 'the next one at 09:00 in its zone');
  const edited = h.automations.update(b.id, { times: '08:30, 20:30', output: 'cards' });
  assert.deepEqual([h.automations.times(edited), edited.output, edited.kind], [['08:30', '20:30'], 'message', 'brief'], 'a brief stays a message to Owner, whatever is asked');
  assert.throws(() => h.automations.remove(b.id), /brief stays; pause it instead/);
  // with no Nova to write it, a run fails with why; it never starts a scout or takes an agent slot
  const failed = await h.automations.run(b.id, 'manual');
  assert.deepEqual([failed.status, failed.error], ['failed', 'Nova is not running.']);
  assert.equal(runs.length, 0);
  assert.equal(h.runningAgents(), 0);
});
