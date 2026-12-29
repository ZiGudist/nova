// A new Nova starts no model run by itself, because on an API key every run costs the person money: a new database seeds
// the newsletter, the brief, Nova's look at itself and its evaluation paused, and h.start() on it runs nothing, however
// long it is left on. A database that already has its automations keeps them exactly as they are. The Automations page's
// words on what a run costs are in automations-page.test.ts.
import { test, type TestContext } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AutomationRow } from '../src/automations.ts';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-auto-paused-'));
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { lastSlot } = await import('../src/automations.ts');

const at = (iso: string) => Date.parse(iso);
const NOW = at('2026-11-02T08:00:00Z');
const DAY = 24 * 3600_000;
/** How far the fake clock moves at a time. Slots fall on it, and a run within 10 minutes of its slot counts as on schedule. */
const HOP = 5 * 60_000;

/** A new database file, as a new Nova makes one. */
const newFile = () => join(mkdtempSync(join(tmpdir(), 'nova-auto-paused-db-')), 'nova.db');
// no projects, so nothing reads GitHub; its own time zone, so the slots below hold on any machine
const config = () => parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, timeZone: 'UTC', projects: {} });
/** Every automation row, whole, as plain objects. */
const rows = (store: InstanceType<typeof Store>) => store.all<AutomationRow>('SELECT * FROM automations ORDER BY id').map(r => ({ ...r }));

/**
 * A Nova started as a real one starts, with h.start(), on a fake clock at NOW. `h.query` counts each model run and hands
 * back an empty edition; with it set, runAgent doesn't stop at NOVA_NO_AGENTS. Eight days of the harness's 2-second ticks
 * take about 46 s, so a timer shorter than a hop fires once a hop, as on a Mac waking from sleep; any other runs as it is.
 */
function startOnFakeClock(t: TestContext, path: string) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: NOW });
  const every = globalThis.setInterval;
  globalThis.setInterval = ((f: () => void, ms: number) => every(f, Math.max(ms, HOP))) as typeof setInterval;
  const h = new Harness(config(), new Store(path));
  const starts: unknown[] = [];
  h.query = ((args: unknown) => {
    starts.push(args);
    return (async function* () { yield { type: 'result', subtype: 'success', is_error: false, result: '', structured_output: { cards: [] }, session_id: 's', total_cost_usd: 0 }; })();
  }) as unknown as typeof h.query;
  // the harness's own ticks, to prove the clock reaches them
  const tick = h.tick.bind(h);
  let ticks = 0;
  h.tick = () => { ticks++; return tick(); };
  h.start();
  t.after(() => { h.stop(); t.mock.timers.reset(); });
  const count = (table: string) => h.store.get<{ n: number }>(`SELECT count(*) n FROM ${table}`)!.n;
  return {
    h,
    ticks: () => ticks,
    /** The model runs started, and the rows in `runs` and `automation_runs`. */
    counts: () => [starts.length, count('runs'), count('automation_runs')],
    /** Moves the clock to a moment, hop by hop, and lets what each hop started go on. */
    until: async (to: number) => {
      while (Date.now() < to) {
        t.mock.timers.tick(Math.min(HOP, to - Date.now()));
        await new Promise(r => setImmediate(r));
      }
    },
    /** Waits for the run under way to end: it goes on through promises and files, which the fake clock doesn't hold up. */
    ended: async () => {
      for (const t0 = performance.now(); performance.now() - t0 < 10_000; await new Promise(r => setImmediate(r))) {
        if (!h.automations.list().some(a => h.automations.isRunning(a.id))) return;
      }
      assert.fail('the run never ended');
    },
  };
}

test("a new database seeds the four automations paused, and an automation the person adds runs at once", () => {
  const h = new Harness(config(), new Store(newFile()));
  assert.deepEqual(h.automations.list().map(a => [a.kind, a.paused]), [['digest', 1], ['brief', 1], ['improve', 1], ['evaluate', 1]]);
  assert.equal(h.automations.soon(), false, 'no run is due, so the Mac app has no reason to keep Nova running');
  const own = h.automations.create({ name: 'Round-up', prompt: 'Summarise what changed', times: '08:00' });
  assert.equal(own.paused, 0, 'the person just asked for it');
  assert.ok(h.automations.next(own));
});

test('eight days on a new database start no model run; a row resumed then has no catch-up run, and its next slot starts one', async t => {
  const { h, ticks, counts, until, ended } = startOnFakeClock(t, newFile());
  await until(NOW + 8 * DAY);
  assert.equal(Date.now(), at('2026-11-10T08:00:00Z'));
  assert.deepEqual(counts(), [0, 0, 0], 'model runs started, rows in runs, rows in automation_runs');
  assert.ok(ticks() >= (8 * DAY) / HOP, `the harness's own timer fired, ${ticks()} times`);

  // the newsletter is the one that reaches the model through runAgent, so h.query sees it
  const digest = h.automations.list().find(a => a.kind === 'digest')!;
  assert.deepEqual([h.automations.times(digest), digest.tz], [['12:00', '20:00'], 'UTC']);
  h.automations.setPaused(digest.id, false);
  // 16 of its slots passed while it was paused: they stay missed
  assert.equal(h.automations.get(digest.id)!.last_slot, at('2026-11-09T20:00:00Z'));
  await until(at('2026-11-10T11:55:00Z'));
  await ended();
  assert.deepEqual(counts(), [0, 0, 0], 'no catch-up run');

  await until(at('2026-11-10T12:05:00Z'));
  await ended();
  assert.deepEqual(counts(), [1, 1, 1], 'its next slot starts one run, which proves the clock reaches the automations');
  const [run] = h.automations.runs();
  assert.deepEqual([run.automation_id, run.trigger, run.slot, run.status], [digest.id, 'schedule', at('2026-11-10T12:00:00Z'), 'done']);
  assert.deepEqual(h.automations.list().filter(a => a.paused).map(a => a.kind), ['brief', 'improve', 'evaluate'], 'the other three stay paused');
});

test('a database file with its automations keeps every row as it is, and its running rows keep their schedule', async t => {
  const path = newFile();
  const old = new Store(path);
  const add = (kind: string, name: string, times: string[], tz: string, output: string, paused: number, last: number) => old.run('INSERT INTO automations (name, kind, prompt, times, tz, output, paused, created_at, last_slot) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    name, kind, `${name}, in the owner's own words`, JSON.stringify(times), tz, output, paused, at('2026-10-01T00:00:00Z'), last);
  // running rows have nothing due at NOW; paused ones have slots behind them that must stay missed
  add('digest', 'My newsletter', ['09:00', '18:00'], 'UTC', 'cards', 0, lastSlot(['09:00', '18:00'], 'UTC', NOW)!);
  add('brief', 'My brief', ['08:30'], 'Europe/Paris', 'message', 1, at('2026-10-20T07:30:00Z'));
  add('improve', 'My look at Nova', ['06:00'], 'UTC', 'message', 0, lastSlot(['06:00'], 'UTC', NOW)!);
  add('evaluate', 'My evaluation', ['08:15'], 'UTC', 'message', 1, at('2026-10-20T08:15:00Z'));
  const before = rows(old);
  old.db.close();

  const { h, counts, until, ended } = startOnFakeClock(t, path);
  // past the slots of both paused rows, before any running row's
  await until(at('2026-11-02T08:45:00Z'));
  assert.deepEqual(rows(h.store), before, 'row by row: paused, times, zone, words and last slot');
  assert.deepEqual(counts(), [0, 0, 0]);

  await until(at('2026-11-02T09:05:00Z'));
  await ended();
  assert.deepEqual(counts(), [1, 1, 1], 'the running newsletter ran at its own 09:00, as it always did');
  assert.deepEqual(h.automations.runs().map(r => [r.automation_id, r.trigger, r.slot]), [[before[0].id, 'schedule', at('2026-11-02T09:00:00Z')]]);
  assert.deepEqual(rows(h.store), [{ ...before[0], last_slot: at('2026-11-02T09:00:00Z') }, ...before.slice(1)], 'only the last slot of the row that ran moved');
});
