// Nova's brief proposes the plan for the next half day. The owner keeps Start on the countdown, so each proposal starts
// by itself a few seconds later, while they may read the brief only hours after. The brief's own prompt used to promise
// that the owner starts each one with "go", so Nova wrote designs that took their Start as their word (to spend money),
// and that word never came. Plain code now tells the brief how its plan starts, from Settings, whatever its prompt says.
import { after, test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'nova-brief-start-'));
process.env.NOVA_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { BRIEF_PROMPT } = await import('../src/automations.ts');
const { fillOwner } = await import('../src/owner.ts');
const { loadRoles } = await import('../src/roles.ts');

/** The brief's prompt as a Nova seeded before this fix holds it: the automation keeps it as the owner leaves it. */
const SEEDED = 'Write the owner\'s brief from the facts below: what happened since the last one, what needs them (ranked, the most urgent first), and the plan for the next half day as proposed objectives, each with give_objective and without start_now, so the owner starts it with "go". Short enough to read on their phone; say nothing the facts don\'t show.';

/** A Nova whose brief turn only keeps the words it was given. */
function harness(start: 'countdown' | 'confirm') {
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, objectiveStart: start, readBackSeconds: 15, projects: {} }), new Store(':memory:'));
  (h as any).tick = async () => {};
  const prompts: string[] = [];
  h.briefHook = async prompt => { prompts.push(prompt); return { ok: true, text: 'Brief.', chatId: null }; };
  const brief = h.automations.list().find(a => a.kind === 'brief')!;
  const run = async () => { const r = await h.automations.run(brief.id, 'manual'); assert.equal(r.status, 'done', r.error ?? ''); return prompts.at(-1)!; };
  return { h, brief, run };
}

test('on the countdown, the brief hears that its plan starts by itself and has none of the owner\'s word, whatever its prompt promises', async () => {
  const { h, brief, run } = harness('countdown');
  // the prompt Nova's database still holds from an older seed: it promises a "go" that the countdown never waits for
  h.automations.update(brief.id, { prompt: SEEDED });
  const prompt = await run();
  const line = 'How the plan starts, read by plain code from Settings (where the words above differ, this holds): Start is the countdown, so each objective you propose here starts by itself 15 seconds later, without waiting for Owner\'s "go", and they may read this brief only later.';
  assert.ok(prompt.includes(line), prompt);
  assert.ok(prompt.includes("None of it has Owner's word: a design never says their Start agrees to anything, and its expert asks you before what is theirs to decide (spending money, a deploy, their accounts), which you take to them."), prompt);
  // in its place: after the owner's prompt, before the facts
  const at = prompt.indexOf(line);
  assert.ok(prompt.indexOf(SEEDED) >= 0 && prompt.indexOf(SEEDED) < at && at < prompt.indexOf('Facts since the last brief'), prompt);
  // Settings saved in place reach the next brief: a countdown of no seconds, then Start back on the owner's press
  h.cfg.readBackSeconds = 0;
  assert.match(await run(), /starts by itself at once, without waiting for Owner's "go"/);
  h.cfg.objectiveStart = 'confirm';
  const pressed = await run();
  assert.match(pressed, /each objective you propose waits until Owner presses Start on its card or says "go"\./);
  assert.doesNotMatch(pressed, /starts by itself/);
});

test("with Start on the owner's press, the brief hears that its plan waits for it", async () => {
  const { run } = harness('confirm');
  const prompt = await run();
  assert.ok(prompt.includes('How the plan starts, read by plain code from Settings (where the words above differ, this holds): each objective you propose waits until Owner presses Start on its card or says "go".'), prompt);
  assert.doesNotMatch(prompt, /starts by itself/);
});

test("neither a new Nova's brief prompt nor Nova's card promises a \"go\": how the plan starts is plain code's to say", async () => {
  const card = fillOwner(loadRoles().get('nova')!.instructions);
  const briefs = card.slice(card.indexOf('Briefs: at 09:00'), card.indexOf('\n', card.indexOf('Briefs: at 09:00')));
  assert.match(briefs, /the plan: the next objectives, each proposed with `give_objective` without `start_now` \(only where the facts or their words point at work\)\. The brief's message says how they start, from Owner's Settings\./);
  assert.doesNotMatch(briefs, /"go"|starts each/);
  assert.doesNotMatch(BRIEF_PROMPT, /"go"|starts it/);
  assert.match(BRIEF_PROMPT, /the plan for the next half day as proposed objectives, each with give_objective and without start_now\./);
  const { run } = harness('countdown');
  const prompt = await run();
  assert.doesNotMatch(prompt, /starts it with "go"/);
  assert.match(prompt, /starts by itself 15 seconds later/);
});
