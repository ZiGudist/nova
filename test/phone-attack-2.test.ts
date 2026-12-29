// A second attack on the phone as the Mac's control center (job 44), after the fix for a project's git remote: a phone's
// settings save must not change it by any spelling, nor slip it in beside a change that may go; and the call route that
// now takes JSON as well as SDP still turns away a plain form. Each BREAK test is a hole found; the others held.
import { after, test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'nova-phone-attack-2-'));
process.env.NOVA_HOME = home;
// Settings reads and writes this file, never the checkout's own nova.config.json
const configPath = join(home, 'nova.config.json');
process.env.NOVA_CONFIG = configPath;

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Nova } = await import('../src/nova.ts');
const { Settings } = await import('../src/settings.ts');
const { Phones, startPhoneServer } = await import('../src/phone.ts');

const [port, phonePort] = await new Promise<number[]>(resolve => {
  const a: Server = createServer().listen(0, '127.0.0.1', () => {
    const b: Server = createServer().listen(0, '127.0.0.1', () => {
      const ports = [(a.address() as any).port, (b.address() as any).port];
      a.close(() => b.close(() => resolve(ports)));
    });
  });
});
const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
const root = mkdtempSync(join(tmpdir(), 'nova-phone-attack-2-repo-'));
sh('git init -q --bare -b main origin.git && git clone -q origin.git project && git clone -q origin.git other', root);
const project = join(root, 'project'), other = join(root, 'other');
sh('git remote rename origin upstream', other);

const raw = {
  port, novaAccount: 'personal',
  accounts: { personal: { label: 'Personal' } },
  projects: {
    // its remote written as origin
    demo: { label: 'Demo', path: project, accounts: ['personal'], remote: 'origin' },
    // its remote not origin: leaving it out of a save would point Nova at origin
    other: { label: 'Other', path: other, accounts: ['personal'], remote: 'upstream' },
  },
  phone: { port: phonePort, hosts: [] },
};
writeFileSync(configPath, JSON.stringify(raw, null, 2) + '\n');
const h = new Harness(parseConfig(structuredClone(raw)), new Store(':memory:'));
(h as any).tick = async () => {};
const nova = new Nova(h);
nova.runAgent = async () => ({ sessionId: 's', text: 'On it.', structured: null, isError: false, usageLimited: false, costUsd: 0 });
const settings = new Settings(h);
h.pulls.refresh = (async () => []) as any;
const phones = new Phones(h.store);
const phoneServer = startPhoneServer(h, nova, phones, phonePort, { settings });
await new Promise(resolve => phoneServer.once('listening', resolve));
after(() => { phoneServer.close(); phoneServer.closeAllConnections(); });

const P = `http://127.0.0.1:${phonePort}`;
const json = { 'content-type': 'application/json' };
const asPhone = (token: string, path: string, init: RequestInit = {}) => fetch(P + path, { ...init, headers: { authorization: `Bearer ${token}`, ...json, ...(init.headers as any) } });
const paired = async (name: string) => {
  const { code } = phones.newCode();
  const r = await fetch(P + '/api/pair', { method: 'POST', headers: json, body: JSON.stringify({ code, name }) });
  assert.equal(r.status, 200);
  return (await r.json()).token as string;
};
const onDisk = () => JSON.parse(readFileSync(configPath, 'utf8'));
const putBack = () => settings.save(structuredClone(raw));
const save = (t: string, config: unknown) => asPhone(t, '/api/settings', { method: 'PUT', body: JSON.stringify({ config }) });

test("a phone can't change a project's git remote by another spelling of it: null, empty, padded, another case, a ref", async () => {
  const t = await paired('Spellings of origin');
  try {
    for (const to of [null, '', ' origin', 'origin\n', 'ORIGIN', 'origin/main', './origin', 'origin --upload-pack=x']) {
      const before = readFileSync(configPath, 'utf8');
      const c = onDisk();
      c.projects.demo.remote = to;
      const r = await save(t, c);
      assert.notEqual(r.status, 200, `remote → ${JSON.stringify(to)} saved`);
      assert.equal(readFileSync(configPath, 'utf8'), before, `remote → ${JSON.stringify(to)}: the file is as it was`);
      assert.equal(h.cfg.projects.demo.remote, 'origin', `remote → ${JSON.stringify(to)}: Nova still uses origin`);
    }
  } finally { putBack(); }
});

test("a phone can't move a project off a remote that isn't origin by leaving it out of its save, nor by adding a second project on the same folder", async () => {
  const t = await paired('Left out');
  try {
    const before = readFileSync(configPath, 'utf8');
    const c = onDisk();
    delete c.projects.other.remote;
    const r = await save(t, c);
    assert.equal(r.status, 403, 'an absent remote is origin, not upstream');
    assert.match(String((await r.json()).error), /^That stays on your Mac: Other's git remote/);
    const c2 = onDisk();
    c2.projects.other2 = { ...c2.projects.other, remote: '--upload-pack=touch /tmp/x' };
    assert.equal((await save(t, c2)).status, 403, 'a second project on the same folder is adding a project');
    assert.equal(readFileSync(configPath, 'utf8'), before);
    assert.equal(h.cfg.projects.other.remote, 'upstream');
  } finally { putBack(); }
});

test("a change to a remote isn't let through beside a change that may go: the whole save is refused, and nothing of it is written", async () => {
  const t = await paired('Mixed');
  try {
    const before = readFileSync(configPath, 'utf8');
    const c = onDisk();
    c.projects.demo.label = 'Renamed';
    c.quietHours = { start: '22:00', end: '07:00' };
    c.projects.other.remote = 'origin';
    const r = await save(t, c);
    assert.equal(r.status, 403);
    assert.equal(readFileSync(configPath, 'utf8'), before);
    assert.deepEqual([h.cfg.projects.demo.label, h.cfg.projects.other.remote, h.cfg.quietHours ?? null], ['Demo', 'upstream', null]);
  } finally { putBack(); }
});

test("the remote's guard doesn't stop a plain save: origin written out where the file leaves it out, or left out where the file says origin", async () => {
  const t = await paired('Plain saves');
  try {
    // the file names origin for demo; a page that leaves it out means the same
    const c = onDisk();
    delete c.projects.demo.remote;
    c.projects.demo.label = 'Demo, again';
    const r = await save(t, c);
    assert.equal(r.status, 200, JSON.stringify(await r.clone().json()));
    assert.equal(h.cfg.projects.demo.remote, 'origin');
    // and now that the file leaves it out, a page that writes origin means the same too
    const c2 = onDisk();
    assert.equal(c2.projects.demo.remote, undefined);
    c2.projects.demo.remote = 'origin';
    c2.projects.demo.label = 'Demo';
    assert.equal((await save(t, c2)).status, 200);
  } finally { putBack(); }
});

test("the call route, which takes JSON now as well as SDP, still turns away a plain form from a page elsewhere, and SDP's type is still what an OpenAI call needs", async () => {
  const t = await paired('Forms');
  for (const [path, type] of [
    ['/api/voice/call', 'text/plain'], ['/api/voice/call', 'application/x-www-form-urlencoded'], ['/api/voice/call', 'multipart/form-data; boundary=x'],
    ['/api/voice/call?service=elevenlabs', 'text/plain'], ['/api/voice/call?service=elevenlabs', 'application/sdp'],
    // JSON is for a call on ElevenLabs only
    ['/api/voice/call', 'application/json'], ['/api/voice/call?service=openai', 'application/json'],
  ] as const) {
    const r = await asPhone(t, path, { method: 'POST', headers: { 'content-type': type }, body: 'v=0' });
    assert.equal(r.status, 415, `${path} as ${type}: ${r.status}`);
  }
  // an unknown service is refused before anything is read
  assert.equal((await asPhone(t, '/api/voice/call?service=other', { method: 'POST', body: '{}' })).status, 400);
  assert.equal(h.calls.state().live, null, 'no call started');
});
