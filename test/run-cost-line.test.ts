import { test } from 'node:test';
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { walled } from './walled.ts';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-test-'));

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { runAgent } = await import('../src/runtime.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
const root = mkdtempSync(join(tmpdir(), 'nova-repo-'));
sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
const project = join(root, 'project');
sh('git config user.email t@example.com && git config user.name Test', project);
writeFileSync(join(project, 'a.txt'), 'one\n');
sh('git add -A && git commit -qm init && git push -q origin main', project);

const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'Personal' } }, projects: { demo: { path: project, accounts: ['personal'] } } }), new Store(':memory:'));
(h as any).tick = async () => {};

/** The SDK as a resumed conversation reports it: total_cost_usd is everything the conversation has cost so far. */
function sdk(session: string, total: number) {
  h.query = (() => (async function* () {
    yield { type: 'system', subtype: 'init', session_id: session, tools: [], mcp_servers: [] };
    yield { type: 'result', subtype: 'success', is_error: false, result: `Done at ${total}.`, session_id: session, total_cost_usd: total, usage: {}, num_turns: 1 };
  })()) as any;
}

const lines = () => h.store.all<{ text: string }>("SELECT text FROM events WHERE kind = 'agent-end' ORDER BY id").map(e => e.text);

test("a resumed agent's activity line shows what its run cost, not its conversation's running total", async () => {
  const run = (resume?: string) => runAgent(h, { address: 'demo/watcher', role: walled(h, 'watcher'), account: 'personal', cwd: project, prompt: 'go', readRoots: [], ...(resume ? { resume } : {}) });
  sdk('watch-1', 75.5);
  await run();
  sdk('watch-1', 77.23);
  await run('watch-1');
  assert.deepEqual(lines(), ['$75.50 · Done at 75.5.', '$1.73 · Done at 77.23.'], "the second turn added $1.73, which is what it shows");
  // a conversation from before run records began: its own cost is unknown, and the line says what the number is
  sdk('older', 40);
  await run('older');
  assert.equal(lines().at(-1), '$40.00 in its conversation so far · Done at 40.');
});
