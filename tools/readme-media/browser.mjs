// A headless Chrome of its own, driven over its DevTools protocol with Node's own WebSocket, so the tool adds no package.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { readPng } from './png.mjs';

const CHROMES = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium'];
// a throwaway profile and no keychain: --use-mock-keychain keeps it from opening the login keychain or asking about it.
// Only this machine and the page's own fonts resolve, so no real person's avatar can reach a picture
const FLAGS = ['--headless=new', '--remote-debugging-port=0', '--use-mock-keychain', '--password-store=basic', '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-extensions',
  '--disable-background-networking', '--disable-component-update', '--hide-scrollbars', '--force-color-profile=srgb', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE fonts.googleapis.com, EXCLUDE fonts.gstatic.com', 'about:blank'];

export async function openChrome(folder) {
  const program = process.env.CHROME || CHROMES.find(p => existsSync(p));
  if (!program) throw new Error('There is no Google Chrome here. Install it, or set CHROME to another build of it.');
  const profile = join(folder, 'chrome');
  mkdirSync(profile, { recursive: true });
  const child = spawn(program, [`--user-data-dir=${profile}`, ...FLAGS], { stdio: 'ignore' });
  const portFile = join(profile, 'DevToolsActivePort');
  for (let i = 0; !existsSync(portFile); i++) {
    if (i > 300 || child.exitCode !== null) throw new Error(`Chrome didn't start: ${program}`);
    await sleep(100);
  }
  const port = readFileSync(portFile, 'utf8').split('\n')[0];
  const target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t => t.type === 'page');
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((ok, no) => { socket.onopen = ok; socket.onerror = no; });
  let next = 0;
  const waiting = new Map();
  socket.onmessage = e => { const m = JSON.parse(e.data), w = waiting.get(m.id); if (w) { waiting.delete(m.id); m.error ? w.no(new Error(`${w.method}: ${m.error.message}`)) : w.ok(m.result); } };
  const send = (method, params = {}) => new Promise((ok, no) => { const id = ++next; waiting.set(id, { ok, no, method }); socket.send(JSON.stringify({ id, method, params })); });
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');

  const run = async expression => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(`in the page: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}\n${expression.slice(0, 200)}`);
    return r.result.value;
  };
  return {
    send, run,
    /** Waits until the page says yes. */
    async until(expression, what, ms = 15_000) {
      for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(40)) if (await run(expression)) return;
      throw new Error(`The page never showed ${what}.`);
    },
    view: (width, height, scale = 1) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false }),
    async goto(url) { await send('Page.navigate', { url }); await sleep(300); await this.until("document.readyState === 'complete'", 'its load'); },
    /** What the page shows now, as `{ width, height, rgba }`; `clip` in the page's own pixels. */
    async shot(clip) {
      const r = await send('Page.captureScreenshot', { format: 'png', ...(clip ? { clip: { ...clip, scale: 1 } } : {}) });
      const png = readPng(Buffer.from(r.data, 'base64'));
      return { width: png.width, height: png.height, rgba: png.frames[0].rgba };
    },
    /** A real press, as a mouse makes it, in the middle of what `selector` finds. */
    async click(selector) {
      const box = await run(`(() => { const b = document.querySelector(${JSON.stringify(selector)}); if (!b) return null; b.scrollIntoView({ block: 'nearest' }); const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      if (!box) throw new Error(`Nothing on the page is ${selector}.`);
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...box });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...box });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...box });
    },
    async close() {
      socket.close();
      if (child.exitCode !== null) return;
      const gone = new Promise(ok => child.once('exit', ok));
      child.kill();
      await Promise.race([gone, sleep(3000)]);
      if (child.exitCode === null) child.kill('SIGKILL');
    },
  };
}
