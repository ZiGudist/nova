import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Each project is one organisation's work: through Nova's github tool, a project's agents never read the repositories of
// another project's GitHub owner (a client's, another employer's), however the call names them. Other repositories, a
// library's or a public one, stay readable, and an agent with no project of its own isn't held to one.
const home = mkdtempSync(join(tmpdir(), 'nova-ghtool-owners-'));
process.env.NOVA_HOME = home;
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { githubTools, ownersNamed } = await import('../src/github.ts');

function harness() {
  const h = new Harness(parseConfig({
    novaAccount: 'personal', accounts: { personal: { label: 'P' } },
    projects: { code: { path: mkdtempSync(join(tmpdir(), 'nova-owners-code-')), repo: 'SampleOrg/orbit', accounts: ['personal'] }, client: { path: mkdtempSync(join(tmpdir(), 'nova-owners-client-')), repo: 'partner/app', accounts: ['personal'] } },
  }), new Store(':memory:'));
  (h as any).tick = async () => {};
  const calls: string[][] = [];
  h.publicGate.refuseWrite = async () => null; // what these judge is the rules: the gate's own tests judge its words (test/public-gate.test.ts)
  h.github.runner = async argv => { calls.push(argv); return { code: 0, stdout: 'ok\n', stderr: '', timedOut: false }; };
  return { h, calls };
}
const run = async (h: InstanceType<typeof Harness>, repo: string | null, args: Record<string, unknown>) => {
  const r: any = await githubTools(h, { address: 'code/job1/expert', role: 'expert', canAsk: true, repo }).find(t => t.name === 'github')!.handler(args as any, {});
  return { text: r.content[0].text as string, error: !!r.isError };
};

test("a project's agents can't read another project's owner's repositories, however the call names them", async () => {
  const { h, calls } = harness();
  for (const args of [
    { args: ['pr', 'view', '1'], repo: 'partner/app' },
    { args: ['pr', 'view', '1', '-R', 'partner/app'] },
    { args: ['pr', 'view', '1', '--repo=Partner/app'] },
    { args: ['api', 'repos/partner/app/pulls'] },
    { args: ['api', '/repos/partner/app/contents/README.md'] },
    { args: ['repo', 'view', 'partner/app'] },
    { args: ['repo', 'list', 'partner'] },
    { args: ['search', 'code', 'secret', '--owner', 'partner'] },
    { args: ['search', 'issues', 'repo:partner/app bug'] },
    { args: ['api', 'search/issues?q=org:partner+token'] },
  ]) {
    const r = await run(h, 'SampleOrg/orbit', args);
    assert.equal(r.error, true, JSON.stringify(args));
    assert.match(r.text, /Refused, and nothing ran: partner's repositories belong to another of .+'s projects; this one's agents read only SampleOrg's\./, JSON.stringify(args));
  }
  assert.deepEqual(calls, [], 'none of them ran');
  assert.ok(h.store.get("SELECT 1 FROM events WHERE kind = 'denied' AND text LIKE '%belong to another%'"), 'each refusal is in the activity log');
});

test("its own organisation's repositories, and anyone else's, stay readable; an agent with no project isn't held to one", async () => {
  const { h, calls } = harness();
  for (const args of [
    { args: ['pr', 'view', '1'] },
    { args: ['pr', 'view', '2'], repo: 'sampleorg/other-service' },
    { args: ['api', 'repos/vercel/next.js/issues/1'] },
    { args: ['search', 'repos', 'mcp server'] },
  ]) {
    const r = await run(h, 'SampleOrg/orbit', args);
    assert.equal(r.error, false, `${JSON.stringify(args)}: ${r.text}`);
  }
  assert.equal(calls.length, 4);
  // Nova's own look-up about no project in particular works across the owner's projects, as before
  const r = await run(h, null, { args: ['pr', 'view', '1'], repo: 'partner/app' });
  assert.equal(r.error, false, r.text);
});

test('the owners a call names', () => {
  assert.deepEqual(ownersNamed(['pr', 'view', '1'], 'Me/x'), ['me']);
  assert.deepEqual(ownersNamed(['pr', 'list', '-Rpartner/app'], null), ['partner']);
  assert.deepEqual(ownersNamed(['search', 'prs', 'is:open user:Someone', '--owner=Org'], null).sort(), ['org', 'someone']);
});
