// Where Nova's updates come from: Nova's own project is the one named `nova`, with its `repo`, so the owner's config keeps
// its source with no change. With no such project a Nova updates from the default constant, and a project under any
// other key is never Nova, whatever repository it names.
import { after, test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeTools, newFake, novaTarball, sha } from './update-fixture.ts';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-update-source-first-'));
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { SelfUpdate } = await import('../src/selfupdate.ts');
const { DEFAULT_REPO } = await import('../src/releases.ts');

const OWNERS = 'sam/nova-private';
const H1 = sha('1');
const LOCK = '{"lockfileVersion":3,"packages":{"":{"name":"nova"}}}\n';
const files = { 'package.json': '{"name":"nova","type":"module"}\n', 'package-lock.json': LOCK, 'src/main.ts': '// H1\n', 'src/db.ts': 'export const DB_FORMAT = 1;\n' };

/** A Nova with these projects, whose every gh call answers as GitHub's `repo` would and fails for any other. */
function nova(projects: Record<string, { repo?: string; base?: string }>, repo: string) {
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-update-source-'));
  const path = mkdtempSync(join(tmpdir(), 'nova-update-source-checkout-'));
  const cfg = parseConfig({ novaAccount: 'p', selfUpdate: true, accounts: { p: { label: 'P' } }, projects: Object.fromEntries(Object.entries(projects).map(([k, p]) => [k, { path, accounts: ['p'], ...p }])) });
  const h = new Harness(cfg, new Store(':memory:'));
  const fake = newFake(H1, repo);
  fake.releases.set(H1, { tarball: novaTarball(H1, files), lock: LOCK });
  const self = new SelfUpdate(h, path);
  self.tools = fakeTools(fake);
  self.trial = async () => {};
  self.exit = () => {};
  self.startedByApp = () => true;
  after(() => self.stop());
  return { h, fake, self };
}
/** A read of one project's pull requests, with one newly merged: what brings a self-update. */
const merged = (project: string, repo: string, number = 70) => ({ project, repo, base: 'main', viewer: 'me', mergeMethod: 'MERGE' as const, baseOid: H1, baseChecks: [], open: [], at: Date.now(), recent: [{ number, title: `P${number}`, url: 'u', state: 'MERGED', base: 'main', head: 'x', author: 'me', ours: true, trusted: true, fork: false, mergedAt: '2026-11-05T00:00:00Z' }] }) as any;

test('the default is the constant, as the design names it', () => {
  assert.equal(DEFAULT_REPO, 'ZiGudist/nova');
});

test("with a project named nova, updates use its repo: the owner's config keeps the private repository as its source", async () => {
  const { fake, self } = nova({ nova: { repo: OWNERS } }, OWNERS);
  assert.deepEqual(self.own(), { key: 'nova', repo: OWNERS, base: 'main' });
  assert.equal(self.view().repo, OWNERS);
  assert.equal(await self.readHead(), H1);
  await self.update(H1, { now: true, by: 'Owner' });
  await self.settled();
  assert.ok(fake.gh.includes(`repos/${OWNERS}/tarball/${H1}`), fake.gh.join(', '));
  assert.ok(fake.gh.every(p => p.startsWith(`repos/${OWNERS}/`)), 'every call goes to its repo');
  assert.ok(fake.gh.every(p => !p.includes(DEFAULT_REPO)), 'none to the default');
});

test('with no such project, updates use the default constant', async () => {
  const { fake, self } = nova({ demo: { repo: 'owner/demo' } }, DEFAULT_REPO);
  assert.equal(self.own(), null);
  assert.deepEqual([self.view().repo, self.view().base], [DEFAULT_REPO, 'main']);
  assert.equal(await self.readHead(), H1);
  await self.update(H1, { now: true, by: 'Owner' });
  await self.settled();
  assert.ok(fake.gh.includes(`repos/${DEFAULT_REPO}/tarball/${H1}`), fake.gh.join(', '));
  assert.ok(fake.gh.every(p => p.startsWith(`repos/${DEFAULT_REPO}/`)), 'every call goes to it');
});

test('a project named nova is Nova by its name, whatever repository it names, and its base is the branch', () => {
  const { self } = nova({ nova: { repo: 'someone/else', base: 'develop' } }, 'someone/else');
  assert.deepEqual(self.own(), { key: 'nova', repo: 'someone/else', base: 'develop' });
  assert.deepEqual([self.view().repo, self.view().base], ['someone/else', 'develop']);
});

test('a project named nova with no repo uses the default, and its merges bring no update', async () => {
  const { fake, self, h } = nova({ nova: {} }, DEFAULT_REPO);
  assert.equal(self.own(), null);
  assert.equal(self.view().repo, DEFAULT_REPO);
  assert.equal(await self.readHead(), H1);
  fake.gh.length = 0;
  await self.look(merged('nova', 'whoever/it-is'));
  await self.look(merged('nova', 'whoever/it-is', 71));
  await self.settled();
  assert.deepEqual(fake.gh, [], 'nothing was read for it');
  assert.equal(self.view().job, null);
  assert.equal(h.store.getKv('self-update:watching:whoever/it-is'), undefined);
});

test("a project with another key is never Nova's own, even naming the default repository or the owner's, and its merges do nothing", async () => {
  for (const repo of [DEFAULT_REPO, OWNERS, OWNERS.toLowerCase()]) {
    const { fake, self, h } = nova({ acme: { repo } }, DEFAULT_REPO);
    assert.equal(self.own(), null, repo);
    assert.equal(self.view().repo, DEFAULT_REPO, 'the update source is the default, not that project');
    await self.look(merged('acme', repo));
    await self.look(merged('acme', repo, 71));
    await self.settled();
    assert.deepEqual(fake.gh, [], `${repo}: nothing was read for its merges`);
    assert.equal(self.view().job, null, `${repo}: no update started`);
    assert.equal(h.store.getKv(`self-update:watching:${repo}`), undefined);
  }
});

test("the project named nova's own merges do bring the update, and another project's beside it don't", async () => {
  const { fake, self } = nova({ nova: { repo: OWNERS }, acme: { repo: `${OWNERS}-other` } }, OWNERS);
  // it runs a commit it can read, and all main holds past it is that merge of the owner's
  mkdirSync(join(self.root, '.git'));
  writeFileSync(join(self.root, '.git', 'HEAD'), `${sha('0')}\n`);
  fake.compare.set(H1, { commits: [{ sha: H1, parents: [sha('0')], message: 'Merge pull request #71' }], files: [] });
  fake.closed.push({ number: 71, title: 'P71', merge_commit_sha: H1, merged_at: '2026-11-05T00:00:00Z', user: { login: 'me' }, author_association: 'OWNER' });
  await self.look(merged('acme', `${OWNERS}-other`));
  assert.equal(fake.gh.length, 0);
  // the first look only notes what merged before; the next merge is news
  await self.look(merged('nova', OWNERS));
  await self.look(merged('nova', OWNERS, 71));
  await self.settled();
  assert.ok(fake.gh.includes(`repos/${OWNERS}/tarball/${H1}`), fake.gh.join(', '));
});
