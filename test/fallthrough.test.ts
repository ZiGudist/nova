import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sandboxAsk } from '../src/sandbox.ts';

test("a call Claude Code's own check stops after the rules allowed it tells the agent why and what works instead", () => {
  const answer = sandboxAsk('Bash', { command: 'rm node_modules' });
  assert.equal(answer.behavior, 'deny');
  const message = answer.behavior === 'deny' ? answer.message : '';
  assert.match(message, /did not run/, 'the agent knows nothing happened');
  assert.match(message, /Claude Code's own permission check/, 'and what stopped it, which the rules hook had let through');
  assert.match(message, /plain commands on literal paths inside your working directory/, 'and what to do instead');
  assert.doesNotMatch(message, /rm node_modules/, 'without quoting the call back');
});
