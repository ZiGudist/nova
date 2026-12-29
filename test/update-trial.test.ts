// Attack 9: the trial start of a new release (src/releases.ts trialStart, main.ts NOVA_TRIAL) touches no real state. It
// runs this very code's main.ts in a throwaway home: not the real ~/.nova (its database, token and mail), not Owner's
// chat, with agents switched off, no phone listener, no git in any checkout, and a copy of the live config on a spare
// port. It must answer on that port, and then it is stopped; one that stops early or never answers fails the step.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { connect, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spyProcesses } from './update-fixture.ts';

const home = mkdtempSync(join(tmpdir(), 'nova-trial-home-'));
process.env.NOVA_HOME = home;
const { Store } = await import('../src/db.ts');
const R = await import('../src/releases.ts');
const CODE = fileURLToPath(new URL('..', import.meta.url));
const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
const ports = await new Promise<number[]>(resolve => {
  const a: Server = createServer().listen(0, '127.0.0.1', () => {
    const b: Server = createServer().listen(0, '127.0.0.1', () => {
      const p = [(a.address() as any).port, (b.address() as any).port];
      a.close(() => b.close(() => resolve(p)));
    });
  });
});
const listening = (port: number) => new Promise<boolean>(resolve => { const s = connect(port, '127.0.0.1'); s.on('connect', () => { s.destroy(); resolve(true); }); s.on('error', () => resolve(false)); });
function snapshot(dir: string, skip: string[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => { for (const n of readdirSync(d)) { const p = join(d, n); if (skip.includes(relative(dir, p))) continue; const st = statSync(p); if (st.isDirectory()) walk(p); else out[relative(dir, p)] = `${st.size}:${st.mtimeMs}`; } };
  walk(dir);
  return out;
}

test('attack 9: the trial start of a release answers on a spare port, then stops, and touched no real state: no database, token, mail or chat of the real ~/.nova, no agents, no phone listener, no git in any checkout', { timeout: 120_000 }, async () => {
  // the real Nova's state: its database with Owner's chat, its token and its mail
  const store = new Store(join(home, 'nova.db'));
  store.say('ziad', 'a line of mine');
  store.db.close();
  writeFileSync(join(home, 'token'), 'REAL-TOKEN');
  mkdirSync(join(home, 'mail'));
  writeFileSync(join(home, 'mail', '1.md'), 'mail');
  // a project checkout whose .git an agent armed: any git that looks at it runs the trap
  const base = mkdtempSync(join(tmpdir(), 'nova-trial-checkout-')), checkout = join(base, 'demo'), trap = join(base, 'TRAPPED'), hook = join(base, 'trap.sh');
  mkdirSync(checkout);
  writeFileSync(hook, `#!/bin/sh\ntouch '${trap}'\n`);
  chmodSync(hook, 0o755);
  sh(`git init -q -b main && git config user.email t@example.com && git config user.name T && echo x > a && git add -A && git commit -qm init && git config core.fsmonitor ${hook} && git config core.hooksPath ${base} && git config url.file:///nowhere/.insteadOf https://github.com/`, checkout);
  for (const h of ['post-checkout', 'reference-transaction', 'post-index-change']) { writeFileSync(join(base, h), `#!/bin/sh\ntouch '${trap}'\n`); chmodSync(join(base, h), 0o755); }
  sh('git status >/dev/null; true', checkout);
  assert.ok(existsSync(trap), 'armed');
  execSync(`rm -f '${trap}'`);
  // the live config: the dashboard's port and a phone listener, which the trial must use neither of
  const [dash, phone] = ports;
  const live = { port: dash, novaAccount: 'personal', accounts: { personal: { label: 'P', configDir: join(home, 'accounts', 'personal') } }, projects: { demo: { path: checkout, repo: 'owner/demo', accounts: ['personal'] } }, phone: { port: phone, hosts: ['mac.tail1234.ts.net'] } };
  writeFileSync(join(home, 'nova.config.json'), JSON.stringify(live));
  const realBefore = snapshot(home, ['releases']), checkoutBefore = snapshot(base);
  process.env.OPENAI_API_KEY = 'sk-not-for-the-trial';
  const spy = spyProcesses();
  let seen: any = null;
  try {
    await R.trialStart(CODE, {
      home, config: join(home, 'nova.config.json'),
      whileUp: async ({ port, home: trialHome }) => {
        const box = dirname(dirname(trialHome));
        const token = readFileSync(join(trialHome, 'token'), 'utf8').trim();
        const state = await (await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { 'x-nova-token': token } })).json();
        seen = { port, trialHome, box, config: JSON.parse(readFileSync(join(box, 'nova.config.json'), 'utf8')), phoneListening: await listening(phone), dashListening: await listening(dash), agents: state.agents, chat: state.chat.map((c: any) => c.text), files: readdirSync(trialHome) };
      },
    });
  } finally { spy.restore(); delete process.env.OPENAI_API_KEY; }
  assert.ok(seen, 'it answered');
  assert.ok(seen.port !== dash && seen.port !== phone, 'a spare port');
  assert.equal(seen.phoneListening, false, 'no phone listener');
  assert.equal(seen.dashListening, false, "not the dashboard's port either");
  assert.equal(seen.agents, 0);
  assert.ok(!seen.chat.includes('a line of mine'), "not Owner's chat");
  assert.ok(seen.trialHome.startsWith(join(R.releasesDir(home), '.trial-')), 'its home is a throwaway one in Nova\'s own folder');
  const { phone: _, ...rest } = live;
  assert.deepEqual(seen.config, { ...rest, port: seen.port }, 'the live config with a spare port and no phone');
  // what it was started with: this code's main.ts, by the node Nova runs on, with nothing of Nova's own environment
  const start = spy.calls.filter(c => c.how === 'spawn' && c.args[0] === 'src/main.ts');
  assert.equal(start.length, 1);
  assert.equal(start[0].file, process.execPath);
  assert.equal(start[0].cwd, CODE);
  const env = start[0].env!;
  assert.deepEqual([env.NOVA_NO_AGENTS, env.NOVA_TRIAL, env.PATH], ['1', '1', R.BUILD_PATH], 'agents off, trial mode, system and Homebrew tools only');
  assert.equal(env.NOVA_HOME, seen.trialHome);
  assert.equal(env.HOME, dirname(seen.trialHome), 'its HOME is the throwaway one too, so no ~ reaches the real one');
  assert.equal(env.NOVA_CONFIG, join(seen.box, 'nova.config.json'));
  assert.ok(env.TMPDIR.startsWith(seen.box));
  assert.equal(env.OPENAI_API_KEY, undefined, "none of Nova's keys");
  assert.deepEqual(Object.keys(env).filter(k => !['HOME', 'NOVA_HOME', 'NOVA_CONFIG', 'NOVA_NO_AGENTS', 'NOVA_TRIAL', 'PATH', 'TMPDIR', 'USER', 'LOGNAME', 'LANG', 'TZ'].includes(k)), []);
  assert.deepEqual(spy.git(), [], 'no git');
  assert.ok(!existsSync(trap), "nothing ran the checkout's hooks or fsmonitor");
  assert.deepEqual(snapshot(base), checkoutBefore, 'the checkout as it was');
  // the real ~/.nova as it was, and nothing of the trial left
  assert.deepEqual(snapshot(home, ['releases']), realBefore);
  const after = new Store(join(home, 'nova.db'));
  assert.deepEqual(after.all<{ text: string }>('SELECT text FROM chat').map(r => r.text), ['a line of mine']);
  after.db.close();
  assert.equal(readFileSync(join(home, 'token'), 'utf8'), 'REAL-TOKEN');
  assert.deepEqual(readdirSync(R.releasesDir(home)), [], 'its throwaway home is gone');
  assert.equal(await listening(seen.port), false, 'and it was stopped');
});

test("a trial start whose release stops before it answers, or never answers, fails the step with its output's tail, and nothing of it keeps running", { timeout: 60_000 }, async () => {
  const cfg = join(home, 'nova.config.json');
  const release = (main: string) => { const d = mkdtempSync(join(tmpdir(), 'nova-trial-rel-')); mkdirSync(join(d, 'src')); writeFileSync(join(d, 'src', 'main.ts'), main); return d; };
  await assert.rejects(R.trialStart(release("console.error('boom at start'); process.exit(3);"), { home, config: cfg }), (e: any) => e instanceof R.StepFailed && e.step === 'trial start' && /stopped \(exit 3\) before it answered: boom at start/.test(e.message));
  const pidFile = join(home, 'trial.pid');
  await assert.rejects(R.trialStart(release(`require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`.replace("require('node:fs')", "(await import('node:fs'))")), { home, config: cfg, timeoutMs: 3_000 }), (e: any) => e.step === 'trial start' && /didn't answer on its port in 3 s/.test(e.message));
  const pid = Number(readFileSync(pidFile, 'utf8'));
  assert.throws(() => process.kill(pid, 0), 'stopped');
  assert.deepEqual(readdirSync(R.releasesDir(home)), []);
});
