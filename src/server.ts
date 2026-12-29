// The dashboard and the CLI talk to Nova through this local server. It listens on 127.0.0.1 only, checks the Host
// header, and requires the token in ~/.nova/token. Its API is the router in src/api.ts, which the owner's phones reach too,
// through their own listener (src/phone.ts) and their own tokens, for everything but what stays on the Mac.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { json, SAFE, serveApi, type Deps } from './api.ts';
import { callStream } from './call.ts';
import type { Harness } from './harness.ts';
import { HARNESS, NOVA, OWNER } from './mailbox.ts';
import type { Nova } from './nova.ts';
import type { Phones } from './phone.ts';
import type { SelfUpdate } from './selfupdate.ts';
import type { Settings } from './settings.ts';
import type { Terminals } from './terminal.ts';

export { aboutOf, chatStepsReply, filesVersion, LINK_MS, mailboxesFor, pairLink, wellFormedJson } from './api.ts';

export function loadToken(home: string): string {
  const path = join(home, 'token');
  if (!existsSync(path)) { writeFileSync(path, randomBytes(24).toString('hex')); chmodSync(path, 0o600); }
  return readFileSync(path, 'utf8').trim();
}

const web = (f: string) => new URL(`../web/${f}`, import.meta.url).pathname;
/**
 * The control center's own files, by the path the page asks for them: its mark (a picture of Nova's sphere, which is
 * also the favicon), Nova's sphere and its stars, its styles and scripts, the theme that lands before the first paint,
 * and the Home Screen app's manifest and icons. Both listeners serve these, read from disk on every load: when one of
 * them changes, open pages offer a reload.
 */
export const DASHBOARD_FILES: Record<string, string> = Object.fromEntries([
  'theme.js', 'nova-mark.js', 'nova-mark.png', 'nova-sphere.js', 'stars.js', 'env-lines.js', 'app.css',
  ...['core', 'rich', 'model', 'shell', 'phone', 'home', 'tasks', 'thread', 'call-audio', 'dock', 'cmdk', 'pulls', 'projects', 'map', 'news', 'activity', 'settings', 'update', 'terminal', 'env', 'boot'].map(f => `app/${f}.js`),
].map(f => [`/${f}`, web(f)]).concat(['manifest.webmanifest', 'icon-180.png', 'icon-512.png'].map(f => [`/${f}`, web(`phone/${f}`)])));
/** What the page and every file of it count as, for the reload offer: the page itself and its files. */
export const WEB_FILES = [web('index.html'), ...Object.values(DASHBOARD_FILES)];
const TYPES: Record<string, string> = { js: 'application/javascript; charset=utf-8', css: 'text/css; charset=utf-8', json: 'application/json', png: 'image/png', webmanifest: 'application/manifest+json' };
export const typeOf = (path: string) => TYPES[path.split('.').pop() ?? ''] ?? 'application/octet-stream';

/**
 * The control center's page, for the Mac (with the main token) or a phone (with none: a phone brings its own token,
 * from pairing). The page knows which it is by `nova-where`.
 */
export const dashboardPage = (where: 'mac' | 'phone', token: string) => readFileSync(web('index.html'), 'utf8')
  .replace('{{NOVA_TOKEN}}', where === 'mac' ? token : '').replace('{{NOVA_WHERE}}', where);

export function startServer(h: Harness, nova: Nova, settings: Settings, port: number, terms?: Terminals, phones?: Phones, self?: SelfUpdate) {
  const token = loadToken(h.home);
  const tokenBytes = Buffer.from(token);
  const proven = (v: unknown) => { if (typeof v !== 'string') return false; const b = Buffer.from(v); return b.length === tokenBytes.length && timingSafeEqual(b, tokenBytes); };
  // the control center carries the token, so it goes only to a request that proves itself: Nova.app sends the token as a
  // header, the owner's browser brings a one-time link from `nova open`. Anything else that reaches the port, an agent's
  // script included, gets the locked page.
  const locked = () => readFileSync(web('locked.html'), 'utf8');
  /** One-time link codes and when each stops working. */
  const links = new Map<string, number>();
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  // the terminal ships with Nova, so the control center needs nothing from the internet but fonts
  const files: Record<string, string> = {
    ...DASHBOARD_FILES,
    '/vendor/xterm.js': new URL('../node_modules/@xterm/xterm/lib/xterm.js', import.meta.url).pathname,
    '/vendor/xterm.css': new URL('../node_modules/@xterm/xterm/css/xterm.css', import.meta.url).pathname,
    '/vendor/addon-fit.js': new URL('../node_modules/@xterm/addon-fit/lib/addon-fit.js', import.meta.url).pathname,
  };
  const d: Deps = { h, nova, settings, terms, phones, links, port, webFiles: WEB_FILES, self };

  const server = createServer(async (req, res) => {
    try {
      if (!hosts.has(req.headers.host ?? '')) return json(res, 403, { error: 'bad host' });
      const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
      if (req.method === 'GET' && url.pathname === '/') {
        const code = url.searchParams.get('link');
        const linked = !!code && (links.get(code) ?? 0) > Date.now();
        if (code) links.delete(code);
        const ok = linked || proven(req.headers['x-nova-token']);
        // no-referrer: a link's code never leaves in a Referer, even after it is spent
        res.writeHead(ok ? 200 : 401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: https://avatars.githubusercontent.com; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'" });
        return res.end(ok ? dashboardPage('mac', token) : locked());
      }
      if (req.method === 'GET' && files[url.pathname]) {
        // libraries keep for a day; Nova's own files are checked each time, so a change shows after a restart
        res.writeHead(200, { 'content-type': typeOf(url.pathname), 'cache-control': url.pathname.startsWith('/vendor/') ? 'max-age=86400' : 'no-cache', ...SAFE });
        return res.end(readFileSync(files[url.pathname]));
      }
      if (!url.pathname.startsWith('/api/')) return json(res, 404, { error: 'not found' });
      if (!proven(req.headers['x-nova-token'])) return json(res, 401, { error: 'token required' });
      return await serveApi(d, req, res, url, { phone: null, alive: () => true });
    } catch (e) {
      json(res, 500, { error: String((e as Error).message ?? e) });
    }
  });
  // a call's sound on ElevenLabs: the page's socket, opened with the ticket its call's start gave it
  server.on('upgrade', (req, socket, head) => callStream(h.calls, req, socket, head, { listener: 'dashboard', hosts }));
  server.listen(port, '127.0.0.1');
  return server;
}

export const SYSTEM_ADDRESSES = [NOVA, HARNESS, OWNER];
