// A big change starts with a plan, before code: its expert reports it as a question, which holds its run, and Nova checks
// it against the design, the ticket and the owner's words. A plan that splits into slices becomes a pull request each:
// one big pull request is hard to review.
import { test } from 'node:test';
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';

const { loadRoles } = await import('../src/roles.ts');
const { fillOwner } = await import('../src/owner.ts');

test("the expert plans a big change before it writes code, measured, with a test for each point and its slices; a small one needs no plan", () => {
  const card = fillOwner(loadRoles(undefined, {}).get('expert')!.instructions);
  assert.match(card, /A big change starts with a plan, before you write code: more than about 5 files or 400 lines, a new table, route or setting, or anything the design leaves open\. Report status "question" with your plan and wait for Nova's answer\./);
  assert.match(card, /the baseline you measured \(where the ticket names a number, measure it/);
  assert.match(card, /the test that will prove each "done when" point/);
  assert.match(card, /the slices, when the work splits into changes that each make sense alone, each its own pull request/);
  assert.match(card, /A small change needs no plan\./);
});

test("Nova checks a plan before its expert builds, splits big work into a pull request a slice, and writes points a check can prove", () => {
  const card = fillOwner(loadRoles(undefined, {}).get('nova')!.instructions);
  assert.doesNotMatch(card, /You need not check a plan/);
  assert.match(card, /a critic reads the change and runs the app in a copy of it \(and reads the expert's fix a second time when it sent the change back\), and its pull request opens/);
  assert.match(card, /A big change starts with a plan: its expert reports it as a question, before it writes code\. Check it against the design, the ticket and Owner's words/);
  assert.match(card, /approve the first slice for this task, and propose each other slice as an objective of its own with `give_objective`/);
  assert.match(card, /one big pull request is hard to review/);
  assert.match(card, /A plan that changes what Owner asked goes to them first, with your recommendation\./);
  assert.match(card, /where the ticket names a number \(statements per request, a time, a size, a count\), put the number in the point/);
});
