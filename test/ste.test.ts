// Nova writes and speaks to the owner in ASD-STE100 Simplified Technical English (src/ste.ts), as they asked, so they
// understand it at once; and work that starts by itself sends their phone a notice of what it does, in the same English.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-ste-'));
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Push } = await import('../src/push.ts');
const { fillOwner } = await import('../src/owner.ts');
const { loadRoles } = await import('../src/roles.ts');
const { STE100 } = await import('../src/ste.ts');
const { novaTools } = await import('../src/tools.ts');

test("Nova's card carries the STE100 rules for every turn, Nubla's and Nova's, filled in with the owner's name", () => {
  const card = fillOwner(loadRoles().get('nova')!.instructions);
  assert.match(card, /How you write: Write to Owner in ASD-STE100 Simplified Technical English, so they understand you at once:\n- Short sentences: at most 20 words for an instruction or a step, at most 25 for a description\./);
  assert.match(card, /This holds for every reply, brief, question, option and decision line, in a quick turn and a full one\./);
  assert.equal(card.split('ASD-STE100 Simplified Technical English, so they').length, 2, 'once');
  for (const r of loadRoles().values()) assert.doesNotMatch(fillOwner(r.instructions), /\{\{ste\}\}|\{\{owner\}\}/, r.name);
  assert.match(STE100, /Keep the names of things exactly as they are: projects, files, commands, ticket keys, pull request numbers\./);
});

function harness(start: 'countdown' | 'confirm' = 'countdown') {
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, objectiveStart: start, readBackSeconds: 15,
    projects: { hawthorn: { label: 'Hawthorn', path: process.env.NOVA_HOME!, accounts: ['personal'] } } }), new Store(':memory:'));
  (h as any).tick = async () => {};
  return h;
}

test("a proposal says the truth about the countdown, and keeps the notice Nova wrote for the owner's phone", async () => {
  const describe = (h: InstanceType<typeof Harness>) => (novaTools(h, {}).find(t => t.name === 'give_objective') as any).description as string;
  assert.match(describe(harness('countdown')), /it starts by itself 15 seconds later unless they cancel it, and their phone gets your notice/);
  assert.match(describe(harness('confirm')), /nothing starts until they start it/);
  const h = harness();
  (h.objectives as any).propose = async () => h.objectives.get(Number(h.store.run("INSERT INTO objectives (at, project, base, account, lead, title, objective, done_when, status, starts_at) VALUES (?, 'hawthorn', 'main', 'personal', 'nova', 'Hawthorn #13', 'x', '[]', 'waiting', ?)", Date.now(), Date.now() + 15_000).lastInsertRowid))!;
  (h.objectives as any).about = () => ({});
  const give = novaTools(h, {}).find(t => t.name === 'give_objective')!;
  const r: any = await give.handler({ project: 'hawthorn', title: 'Hawthorn #13', objective: 'x', done_when: ['d'], notice: 'Nova merges main into pull request #13. Then it fixes the frame pipeline, so the checks can run.' } as any, {});
  assert.equal(r.isError, undefined, r.content?.[0]?.text);
  assert.equal(h.objectives.get(1)!.notice, 'Nova merges main into pull request #13. Then it fixes the frame pipeline, so the checks can run.');
});

test("work that starts by itself sends the phone its notice and how to stop it, outside quiet hours; a card on the countdown isn't pushed as one to start", async () => {
  const h = harness();
  const push = new Push(h);
  push.gather = 10;
  const sent: { title: string; body: string }[] = [];
  push.send = async n => { sent.push({ title: n.title, body: n.body }); return 1; };
  h.store.run('INSERT INTO push_subs (phone_id, endpoint, p256dh, auth, at) VALUES (1, ?, ?, ?, ?)', 'https://web.push.apple.com/x', 'k', 'a', Date.now());
  push.watch();
  const settle = () => new Promise(r => setTimeout(r, 60));
  await settle();
  // on the countdown: a card that waits a few seconds, then starts by itself
  const id = Number(h.store.run("INSERT INTO objectives (at, project, base, account, lead, title, objective, done_when, status, starts_at, notice) VALUES (?, 'hawthorn', 'main', 'personal', 'nova', 'Hawthorn #13: merge main in', 'x', '[]', 'waiting', ?, ?)",
    Date.now(), Date.now() + 15_000, 'Nova merges main into pull request #13. Then it fixes the frame pipeline, so the checks can run.').lastInsertRowid);
  h.store.changed('objectives');
  await settle();
  assert.deepEqual(sent, [], 'no "Ready to start" for a card that starts by itself');
  h.store.run("UPDATE objectives SET status = 'started', decided_at = ?, decided_by = 'the countdown' WHERE id = ?", Date.now(), id);
  // one with no notice of Nova's says what it is in plain words
  const bare = Number(h.store.run("INSERT INTO objectives (at, project, base, account, lead, title, objective, done_when, status, decided_at, decided_by) VALUES (?, 'hawthorn', 'main', 'personal', 'nova', 'ENG-337: measure the export cost', 'x', '[]', 'started', ?, 'the countdown')", Date.now(), Date.now()).lastInsertRowid);
  h.store.changed('objectives');
  await settle();
  const quiet = h.cfg.quietHours;
  const at = new Date(), now = at.getHours() * 60 + at.getMinutes();
  const inQuiet = !!quiet && (() => { const [a, b] = [quiet.start, quiet.end].map(t => Number(t.slice(0, 2)) * 60 + Number(t.slice(3))); return a <= b ? now >= a && now < b : now >= a || now < b; })();
  if (inQuiet) return;
  assert.deepEqual(sent, [
    { title: 'Nova started work', body: `Nova merges main into pull request #13. Then it fixes the frame pipeline, so the checks can run. To stop it, say "stop ${id}".` },
    { title: 'Nova started work', body: `Nova started work on Hawthorn: ENG-337: measure the export cost. To stop it, say "stop ${bare}".` },
  ]);
  // each once
  h.store.changed('objectives');
  await settle();
  assert.equal(sent.length, 2);
});
