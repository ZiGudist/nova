import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { deepOnly } from './quick-turns.ts';
import { execSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Work that waits for Owner's OK is heard, not only seen: Nova's own line says how they start it, and the harness's
// "Waiting for your OK" line is marked as a wait, so a device reading aloud can read it too, and the phone gets the mark.
process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-wait-'));
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Nova } = await import('../src/nova.ts');
const { phoneState } = await import('../src/phone.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
function setup(objectiveStart?: 'confirm' | 'countdown') {
  const root = mkdtempSync(join(tmpdir(), 'nova-wait-repo-'));
  sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh('git config user.email t@example.com && git config user.name Test', project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-wait-'));
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'Personal' } }, projects: { demo: { label: 'Demo', path: project, accounts: ['personal'] } }, ...(objectiveStart ? { objectiveStart } : {}) }), new Store(':memory:'));
  (h as any).tick = async () => {};
  const nova = new Nova(h);
  return { h, nova };
}
async function propose(nova: any) {
  let said = '';
  nova.runAgent = deepOnly(async (spec: any) => {
    const t = spec.tools.find((x: any) => x.name === 'give_objective');
    said = (await t.handler({ project: 'demo', title: 'Export as CSV', objective: 'Add a CSV export.', done_when: ['a CSV downloads'] }, {})).content[0].text;
    return { sessionId: 's', text: 'Proposed.', structured: null, isError: false, usageLimited: false, costUsd: 0 };
  });
  await nova.hear('Plan a CSV export for demo');
  for (let i = 0; i < 3000 && !said; i++) await new Promise(r => setTimeout(r, 10));
  return said;
}

test("work that waits for his OK: Nova is told to say how he starts it, and the harness's line is marked as a wait about it", async () => {
  const { h, nova } = setup();
  const said = await propose(nova);
  const o = h.store.get<any>('SELECT id FROM objectives ORDER BY id DESC LIMIT 1');
  assert.match(said, new RegExp(`It waits for Owner: they start it by pressing Start on its card, or by typing "go ${o.id}"\\.`));
  assert.match(said, new RegExp(`say in one line what you proposed, from which branch, and that it waits for them to press Start or type "go ${o.id}"`, 'i'));
  assert.doesNotMatch(said, /don't ask him to confirm in words/, 'the old wording, which left the wait unsaid');
  const wait = h.store.get<any>("SELECT * FROM chat WHERE who = 'system' ORDER BY id DESC LIMIT 1");
  assert.match(wait.text, /^Waiting for your OK: objective #/);
  assert.deepEqual([wait.kind, wait.objective_id], ['wait', o.id]);
  // the phone gets the mark and the objective, to read it aloud the same way
  const p = phoneState(h, nova, { id: 1, name: 'iPhone' } as any).chat.find((c: any) => c.id === wait.id)!;
  assert.deepEqual([p.kind, p.objective_id], ['wait', o.id]);
});

test("work that starts by itself in a few seconds: Nova says so and how to stop it, and that line is a wait too", async () => {
  const { h, nova } = setup('countdown');
  const said = await propose(nova);
  const o = h.store.get<any>('SELECT id FROM objectives ORDER BY id DESC LIMIT 1');
  assert.match(said, /It starts by itself in \d+ seconds unless Owner says "cancel"\./);
  assert.match(said, /and that it starts by itself unless they say cancel/i);
  const wait = h.store.get<any>("SELECT * FROM chat WHERE who = 'system' ORDER BY id DESC LIMIT 1");
  assert.match(wait.text, /^Starting in \d+ seconds: objective #/);
  assert.deepEqual([wait.kind, wait.objective_id], ['wait', o.id]);
  h.objectives.cancel(o.id, 'test', false);
});
