import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { deepOnly } from './quick-turns.ts';
import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fillOwner } from '../src/owner.ts';

// What Nova already checked in the code reaches the expert as facts to start from, marked as checked and with the commit
// its base was at, so the expert doesn't search again for what Nova found, or ask what Nova has already answered.
process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-findings-'));
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Nova } = await import('../src/nova.ts');
const { taskText } = await import('../src/objectives.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'nova-findings-repo-'));
  sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh('git config user.email t@example.com && git config user.name Test', project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-findings-'));
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'Personal' } }, projects: { demo: { label: 'Demo', path: project, accounts: ['personal'] } } }), new Store(':memory:'));
  (h as any).tick = async () => {};
  const nova = new Nova(h);
  return { h, nova, sha: sh('git rev-parse HEAD', project) };
}
const FINDINGS = 'There is no route named "reports". The closest is the Usage page (src/routes/usage-page.ts), and Team Settings still links to it from its header and every team row.';
async function propose(nova: any, findings?: string) {
  let r: any = null;
  nova.runAgent = deepOnly(async (spec: any) => {
    const t = spec.tools.find((x: any) => x.name === 'give_objective');
    r = await t.handler({ project: 'demo', title: 'Retire the old half of the Usage page', objective: 'Remove what only old accounts use.', done_when: ['old parts gone'], ...(findings ? { findings } : {}) }, {});
    return { sessionId: 's', text: 'Proposed.', structured: null, isError: false, usageLimited: false, costUsd: 0 };
  });
  await nova.hear('Plan it');
  for (let i = 0; i < 3000 && !r; i++) await new Promise(res => setTimeout(res, 10));
  return r;
}
/** What its expert starts from: its step's brief, once code has started the task. */
async function expertBrief(h: any, objective: number): Promise<string> {
  for (let i = 0; i < 800 && !h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", objective); i++) await new Promise(r => setTimeout(r, 25));
  const job = h.store.get('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id LIMIT 1', objective);
  return h.store.steps(job.id)[0].brief;
}

test("Nova's findings reach the expert marked as already checked, with the commit its base was at, to start from rather than search again", async () => {
  const { h, nova, sha } = setup();
  await propose(nova, FINDINGS);
  const o = h.store.get<any>('SELECT * FROM objectives ORDER BY id DESC LIMIT 1');
  assert.deepEqual([o.findings, o.findings_sha], [FINDINGS, sha], "kept with the base's commit as Nova proposed");
  h.objectives.start(o.id, 'Owner');
  const brief = await expertBrief(h, o.id);
  assert.match(brief, /ALREADY CHECKED by Nova in the code before proposing\. Start from these, and don't search for them again\./);
  assert.ok(brief.includes(`main was at ${sha.slice(0, 7)} when Nova proposed this: check only what they don't cover, and what changed since (git diff ${sha.slice(0, 7)}..HEAD).`));
  assert.ok(brief.includes(FINDINGS));
  assert.equal(brief, taskText(h.objectives.get(o.id)!), 'its brief is the task as taskText writes it');
});

test('without findings there is no such block', async () => {
  const { h, nova } = setup();
  await propose(nova);
  const o = h.store.get<any>('SELECT * FROM objectives ORDER BY id DESC LIMIT 1');
  assert.equal(o.findings, null);
  h.objectives.start(o.id, 'Owner');
  assert.doesNotMatch(await expertBrief(h, o.id), /ALREADY CHECKED/);
  assert.doesNotMatch(taskText(o), /ALREADY CHECKED/);
});

test("the roles: Nova asks Owner first what only he can answer and passes on what it checked; the expert starts from it", () => {
  const role = (r: string) => fillOwner(readFileSync(new URL(`../roles/${r}.md`, import.meta.url), 'utf8'));
  assert.match(role('nova'), /If your look leaves a question only Owner can answer[^.]*, ask them with `offer_choices` before you propose/);
  assert.match(role('nova'), /put what you checked in `findings`/);
  assert.match(role('expert'), /ALREADY CHECKED block is Nova's own look at the code: start from it\. Don't repeat that search/);
});
