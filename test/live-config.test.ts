// Where Nova's settings live once it runs from releases: the live config in ~/.nova/nova.config.json, which a release
// reads instead of its own committed copy, and Owner's model and effort choices from Settings in ~/.nova/roles.json,
// laid over whatever role cards the release has. Updates and rollbacks change the code folder, never these.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const home = mkdtempSync(join(tmpdir(), 'nova-live-config-'));
process.env.NOVA_HOME = home;
delete process.env.NOVA_CONFIG;
const C = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Settings } = await import('../src/settings.ts');
const { loadRoles, readRoleChoices, roleChoicesPath } = await import('../src/roles.ts');
const CODE = fileURLToPath(new URL('..', import.meta.url));

const cfg = (port: number) => ({ port, novaAccount: 'personal', selfUpdate: false, accounts: { personal: { label: 'P' } }, projects: {} });

test('the live config: NOVA_CONFIG first, then ~/.nova/nova.config.json once it is there, and only before that the code folder\'s', () => {
  assert.equal(C.defaultConfigPath(), join(CODE, 'nova.config.json'), 'no live config yet: the checkout\'s, as before the first switch');
  writeFileSync(join(home, 'nova.config.json'), JSON.stringify(cfg(4999)));
  assert.equal(C.defaultConfigPath(), join(home, 'nova.config.json'));
  assert.equal(C.loadConfig().port, 4999);
  process.env.NOVA_CONFIG = join(home, 'other.json');
  assert.equal(C.defaultConfigPath(), join(home, 'other.json'));
  delete process.env.NOVA_CONFIG;
});

test("a release never reads its own nova.config.json, main's committed copy: with no live config it doesn't start, and says where its settings belong", async () => {
  const relHome = mkdtempSync(join(tmpdir(), 'nova-live-config-rel-'));
  const release = join(relHome, 'releases', 'f'.repeat(40));
  mkdirSync(join(release, 'src'), { recursive: true });
  cpSync(join(CODE, 'src', 'config.ts'), join(release, 'src', 'config.ts'));
  symlinkSync(join(CODE, 'node_modules'), join(release, 'node_modules'));
  writeFileSync(join(release, 'nova.config.json'), JSON.stringify(cfg(9999)));
  process.env.NOVA_HOME = relHome;
  try {
    const RC = await import(join(release, 'src', 'config.ts'));
    assert.equal(RC.defaultConfigPath(), join(relHome, 'nova.config.json'), "never the release's own copy");
    assert.throws(() => RC.loadConfig(), /Nova's settings aren't at .*nova\.config\.json/);
    writeFileSync(join(relHome, 'nova.config.json'), JSON.stringify(cfg(4747)));
    assert.equal(RC.loadConfig().port, 4747, 'the live one');
  } finally { process.env.NOVA_HOME = home; }
});

test('Settings saves the live config in ~/.nova, whole or not at all, readable by Owner alone; editConfig (voice, the CLI) writes the same file', () => {
  const live = join(home, 'nova.config.json');
  writeFileSync(live, JSON.stringify(cfg(4999)));
  const h = new Harness(C.parseConfig(cfg(4999)), new Store(':memory:'));
  const settings = new Settings(h);
  assert.equal(settings.view().configPath, live);
  assert.equal(settings.view().roleChoicesPath, join(home, 'roles.json'));
  settings.save({ ...cfg(4999), maxAgents: 3 });
  assert.equal(JSON.parse(readFileSync(live, 'utf8')).maxAgents, 3);
  assert.equal(statSync(live).mode & 0o777, 0o600);
  C.editConfig(raw => { raw.selfUpdate = true; });
  assert.equal(JSON.parse(readFileSync(live, 'utf8')).selfUpdate, true);
  assert.ok(!existsSync(join(CODE, 'nova.config.json')) || !readFileSync(join(CODE, 'nova.config.json'), 'utf8').includes('"maxAgents": 3'), "the code folder's copy is untouched");
});

test("Owner's role choices live in ~/.nova/roles.json, laid over whatever cards a release has, so an update or a rollback keeps them", () => {
  const h = new Harness(C.parseConfig(cfg(4999)), new Store(':memory:'));
  const settings = new Settings(h);
  const card = readFileSync(join(CODE, 'roles', 'expert.md'), 'utf8');
  settings.setRole('expert', 'claude-sonnet-5-5', 'max');
  assert.equal(readFileSync(join(CODE, 'roles', 'expert.md'), 'utf8'), card, 'the card is never written');
  assert.deepEqual(JSON.parse(readFileSync(roleChoicesPath(), 'utf8')), { expert: { model: 'claude-sonnet-5-5', effort: 'max' } });
  assert.deepEqual([h.role('expert').model, h.role('expert').effort], ['claude-sonnet-5-5', 'max'], 'the running Nova uses it at once');
  // two releases' cards, an update and a rollback apart: the choice is laid over each
  for (const effort of ['high', 'low']) {
    const dir = mkdtempSync(join(tmpdir(), 'nova-roles-'));
    writeFileSync(join(dir, 'expert.md'), card.replace(/^effort:.*$/m, `effort: ${effort}`));
    writeFileSync(join(dir, 'scout.md'), readFileSync(join(CODE, 'roles', 'scout.md'), 'utf8'));
    const roles = loadRoles(dir);
    assert.deepEqual([roles.get('expert')!.model, roles.get('expert')!.effort], ['claude-sonnet-5-5', 'max']);
    assert.equal(roles.get('scout')!.model, loadRoles(join(CODE, 'roles'), {}).get('scout')!.model, 'no choice: the card as it is');
  }
  // a choice the same as the card's own is dropped: the card's later changes reach it
  const own = loadRoles(undefined, {}).get('expert')!;
  settings.setRole('expert', own.model, own.effort ?? null);
  assert.deepEqual(readRoleChoices(), {});
  assert.throws(() => settings.setRole('expert', 'gpt-9', null), /unknown model/);
  assert.throws(() => settings.setRole('nobody', 'claude-opus-5-5', null), /no role nobody/);
  // anything else in the file is passed over, never applied
  writeFileSync(roleChoicesPath(), JSON.stringify({ expert: { model: 'evil', effort: 'max' }, lead: { model: 'claude-haiku-5-5', effort: 'turbo' }, '../x': { model: 'claude-haiku-5-5' }, writer: { model: 'claude-haiku-5-5', effort: null } }));
  assert.deepEqual(readRoleChoices(), { writer: { model: 'claude-haiku-5-5', effort: null } });
});
