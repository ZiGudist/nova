// A change inside a .claude folder never lands through a task: when the expert reports, the harness finds the branch's
// changes under **/.claude/** (git.claudeChanges) and sends it back, since Nova never merges Claude Code's project files.
// A free expert can still write there, so both cards say it up front. Two tasks in one night found out only at their
// report, and Nova had designed one of them that way because its own card didn't mention the rule.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-claude-cards-'));
const { loadRoles } = await import('../src/roles.ts');
const { fillOwner, useConfig } = await import('../src/owner.ts');

// a configured owner, so a name written into a card instead of {{owner}} shows
useConfig({ owner: 'Sam Lee' });
const roles = loadRoles(undefined, {});
/** A card's lines as its agent reads them, with the owner filled in (src/runtime.ts). */
const card = (name: string) => fillOwner(roles.get(name)!.instructions).split('\n');
/** The card's line that starts with `start`, and where it sits. */
function lineOf(lines: string[], start: string) {
  const at = lines.findIndex(l => l.startsWith(start));
  assert.ok(at >= 0, `a line starting "${start}"`);
  return { line: lines[at], at };
}

test('the expert hears up front that a .claude change never lands through a task, and asks before writing one', () => {
  const lines = card('expert');
  const { line, at } = lineOf(lines, '- A change inside a .claude folder');
  assert.match(line, /^- A change inside a \.claude folder, anywhere in the repository, never lands through a task/);
  assert.match(line, /Nova never merges Claude Code's project files, which are Sam Lee's to change/, "the harness's own reason");
  assert.match(line, /If the brief seems to need one, report status "question" before you write it\./);
  // right after the line on what a free shell may not do, so no wall there doesn't read as "it lands"
  assert.equal(at, lineOf(lines, '- Your shell is your own').at + 1);
});

test("Nova's card says under New work that a .claude change is planned as the owner's to land, not as an expert's objective", () => {
  const lines = card('nova');
  const start = lines.indexOf('New work: design it with Sam Lee, then hand it off.');
  assert.ok(start >= 0, 'the New work section');
  const end = lines.indexOf('', start);
  const { line, at } = lineOf(lines, "- A change inside a project's .claude folder");
  assert.ok(at > start && at < end, 'under New work');
  assert.match(line, /^- A change inside a project's \.claude folder, at any depth, can't land through an objective/);
  assert.match(line, /the harness never merges Claude Code's project files and refuses them when the expert reports/);
  assert.match(line, /Plan it with Sam Lee as theirs to land, not as an expert's objective/);
});
