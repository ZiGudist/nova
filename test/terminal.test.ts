import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { homedir } from 'node:os';
import pty, { type IPty } from 'node-pty';
import type { Config } from '../src/config.ts';
import { ensureSpawnHelper, SCROLLBACK, Terminals, terminalEnv } from '../src/terminal.ts';

const cfg = { accounts: { personal: { label: 'Personal' }, 'orbit-a': { label: 'Orbit A', configDir: '/tmp/nova-test/orbit-a' } } } as unknown as Config;

/**
 * Whether a pseudo-terminal starts here, the way the terminals start their shells, and runs /usr/bin/true in it to the
 * end. An agent's shell, one of Nova's own sandboxes, refuses node-pty's posix_spawnp.
 */
async function ptyStarts(): Promise<boolean> {
  let proc: IPty;
  try {
    ensureSpawnHelper();
    proc = pty.spawn('/usr/bin/true', [], { name: 'xterm-256color', cols: 100, rows: 30, cwd: homedir(), env: terminalEnv('personal', undefined) });
  } catch { return false; }
  return new Promise(resolve => {
    const timer = setTimeout(() => { try { proc.kill(); } catch { /* gone */ } resolve(false); }, 10_000);
    proc.onExit(({ exitCode }) => { clearTimeout(timer); resolve(exitCode === 0); });
  });
}
const needsPty = { skip: !(await ptyStarts()) && "a pseudo-terminal can't start here (Nova's sandboxes refuse it)" };

/** Waits until the terminal's output so far contains the text. */
async function until(t: Terminals, account: string, text: string, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (t.open(account).output.includes(text)) return;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error(`no "${text}" in:\n${t.open(account).output.slice(-2000)}`);
}

test('a terminal uses its own account\'s login folder and keeps Owner\'s environment, without Nova\'s', () => {
  const base = { HOME: '/Users/z', GH_TOKEN: 'gho_x', NOVA_HOME: '/x', CLAUDE_CONFIG_DIR: '/elsewhere', CLAUDECODE: '1', PATH: '/bin' };
  const a = terminalEnv('orbit-a', '/tmp/a', base);
  assert.equal(a.CLAUDE_CONFIG_DIR, '/tmp/a');
  assert.equal(a.GH_TOKEN, 'gho_x', 'his shell keeps his own tokens');
  assert.equal(a.NOVA_HOME, undefined);
  assert.equal(a.CLAUDECODE, undefined);
  assert.equal(a.NOVA_TERMINAL_ACCOUNT, 'orbit-a');
  const p = terminalEnv('personal', undefined, base);
  assert.equal(p.CLAUDE_CONFIG_DIR, undefined, 'Personal uses the default login, not a parent\'s folder');
});

test('a terminal runs a real shell, keeps its output for a page that opens it later, and closes', needsPty, async () => {
  const t = new Terminals(cfg);
  try {
    const first = t.open('orbit-a', 90, 20);
    assert.equal(first.info.running, true);
    assert.equal(first.info.configDir, '/tmp/nova-test/orbit-a');
    t.write('orbit-a', 'echo "acct=$NOVA_TERMINAL_ACCOUNT dir=$CLAUDE_CONFIG_DIR"; echo "tty-$(test -t 0 && echo yes)"\r');
    await until(t, 'orbit-a', 'acct=orbit-a dir=/tmp/nova-test/orbit-a');
    await until(t, 'orbit-a', 'tty-yes');
    // a second page gets the same shell, with what was already printed
    const again = t.open('orbit-a');
    assert.equal(again.info.pid, first.info.pid);
    assert.match(again.output, /acct=orbit-a/);

    t.write('orbit-a', 'sleep 5\r');
    let busy: string[] = [];
    for (let i = 0; i < 100 && !busy.length; i++) { await new Promise(r => setTimeout(r, 50)); busy = t.busy(); }
    assert.match(busy[0] ?? '', /sleep in the Orbit A terminal/);
    t.write('orbit-a', '\x03');

    const exited = once(t, 'exit');
    t.close('orbit-a');
    await exited;
    assert.equal(t.info('orbit-a').running, false);
    assert.throws(() => t.write('orbit-a', 'x'), /isn't running/);
    assert.throws(() => t.open('nobody'), /no account/);
  } finally { t.stopAll(); }
});

test('output kept for later is capped', needsPty, async () => {
  const t = new Terminals(cfg);
  try {
    t.open('personal');
    t.write('personal', `head -c ${SCROLLBACK + 50_000} /dev/zero | tr '\\0' x; echo; echo done-big\r`);
    await until(t, 'personal', 'done-big', 30_000);
    assert.ok(t.open('personal').output.length <= SCROLLBACK);
  } finally { t.stopAll(); }
});
