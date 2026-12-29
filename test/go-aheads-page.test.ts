// Needs you, with go-aheads: an approval is one item, its card, though Nova also asks about it in the chat with Go
// ahead and No under its line; any other question of Nova's with buttons is listed as before. The page's own scripts
// (core.js, rich.js, model.js) run in a VM on test/page-dom.ts's document.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { Doc } from './page-dom.ts';

function page() {
  const doc = new Doc();
  const meta = doc.createElement('meta'); meta.setAttribute('name', 'nova-token'); meta.content = 'dash-token'; doc.documentElement.prepend(meta);
  const sandbox: Record<string, any> = {
    document: doc, console, performance, TextDecoder,
    setTimeout: (f: () => void, ms?: number) => { const x = setTimeout(f, ms); x.unref(); return x; }, clearTimeout, setInterval: () => 1, clearInterval: () => {}, requestAnimationFrame: () => 1,
    location: { search: '', pathname: '/', hash: '' }, history: { replaceState() {} }, matchMedia: () => ({ matches: true }),
    localStorage: { getItem: () => null, setItem() {} },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' }),
  };
  sandbox.window = sandbox;
  createContext(sandbox);
  for (const f of ['core.js', 'rich.js', 'model.js']) runInContext(readFileSync(new URL(`../web/app/${f}`, import.meta.url), 'utf8'), sandbox, { filename: f });
  runInContext(`'use strict'; function render() {}`, sandbox);
  return (code: string) => runInContext(code, sandbox);
}

test("an approval is one item in Needs you, its card, though Nova asks about it in the chat; Nova's other questions are listed as before", () => {
  const run = page();
  const now = Date.now();
  run(`S = { jobs: [{ id: 1, project: 'demo', status: 'running', objective_id: null }], approvals: [{ id: 7, agent: 'demo/job1/builder', summary: 'npm install left-pad', reason: 'it installs packages', job_id: 1, at: ${now} }], objectives: [], readyToMerge: [], drafts: [], chat: [
    { id: 40, at: ${now}, who: 'nova', text: "Demo job 1's builder needs your OK for one step: running a command.", job_id: 1, chosen: null, choices: { question: 'Go ahead?', options: [{ label: 'Go ahead' }, { label: 'No' }], recommended: false, approval: 7 } },
    { id: 41, at: ${now}, who: 'nova', text: 'Which branch?', chosen: null, choices: { question: 'Which branch should it start from?', options: [{ label: 'main' }, { label: 'develop' }], recommended: true } },
  ] }`);
  const items = run('JSON.stringify(needsYou().map(n => [n.kind, n.key]))');
  assert.deepEqual(JSON.parse(items), [['approval', 'a7'], ['question', 'q41']]);
});
