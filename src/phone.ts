// The owner's phones. Each pairs once with a code made on the Mac and gets its own token; the Mac keeps only the token's
// hash. A phone talks to its own listener on 127.0.0.1, which `tailscale serve` publishes to the owner's tailnet. That
// listener serves the control center itself, as the Mac has it in its narrow layout, and its API through the same
// router as the Mac's (src/api.ts), for everything but what stays on the Mac: their "shell and keys". The page it serves
// carries no main token, and the main token never works here. Agents' shells can reach every local port, so every
// route but pairing asks for a phone's token.
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { readFileSync } from 'node:fs';
import { json, NOT_PAIRED, phoneStateOf, SAFE, serveApi, type Deps } from './api.ts';
import { callStream } from './call.ts';
import type { Store } from './db.ts';
import type { Harness } from './harness.ts';
import type { Nova } from './nova.ts';
import { PushError, type Push } from './push.ts';
import { dashboardPage, DASHBOARD_FILES, typeOf, WEB_FILES } from './server.ts';
import type { SelfUpdate } from './selfupdate.ts';
import type { Settings } from './settings.ts';

/** How long a pairing code works, and how many wrong tries end it. */
export const PAIR_MS = 5 * 60_000;
export const PAIR_TRIES = 5;
/** Crockford's base32: no I, L, O or U, so a code reads back without doubt. */
const CODE_LETTERS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export interface PhoneRow { id: number; name: string; token_hash: string; paired_at: number; last_seen: number | null }

export class PairError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

const hash = (token: string) => createHash('sha256').update(token).digest('hex');
/** A code as the owner types it: case, spaces and dashes don't matter, and I, L and O count as 1, 1 and 0. */
export const normalCode = (s: string) => s.toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');

export class Phones {
  private store: Store;
  /** The one open code, if any: a new one replaces it. It lives only in memory, so a restart ends it. */
  private open: { code: string; until: number; tries: number } | null = null;
  /** Notifications, when phone access is on. */
  push?: Push;
  constructor(store: Store) { this.store = store; }

  /** A code that pairs one phone: it works once, for five minutes. Only the main token can ask for one. */
  newCode(): { code: string; until: number } {
    const code = Array.from({ length: 8 }, () => CODE_LETTERS[randomInt(CODE_LETTERS.length)]).join('');
    this.open = { code, until: Date.now() + PAIR_MS, tries: 0 };
    this.store.event('phone', 'a pairing code was made; it works once, for five minutes');
    this.store.changed('phones');
    return { code, until: this.open.until };
  }
  cancelCode(): boolean {
    const had = !!this.open;
    this.open = null;
    if (had) this.store.changed('phones');
    return had;
  }
  /** Whether a code is open, for the dashboard: never the code itself. */
  pairing() { return this.open && this.open.until > Date.now() ? { until: this.open.until, tries: this.open.tries } : null; }

  /** The phone's side: the right code, while it works, gives that phone its own token. */
  pair(code: unknown, name: unknown): { phone: { id: number; name: string }; token: string } {
    const open = this.open;
    if (!open || open.until <= Date.now()) {
      this.open = null;
      throw new PairError(410, open ? 'That code has run out. Make a new one on the Mac.' : 'No pairing code is open. Make one on the Mac: Settings → Phones, or nova phone pair.');
    }
    const given = Buffer.from(normalCode(String(code ?? ''))), want = Buffer.from(open.code);
    if (given.length !== want.length || !timingSafeEqual(given, want)) {
      open.tries++;
      if (open.tries < PAIR_TRIES) throw new PairError(403, `That code is wrong. ${PAIR_TRIES - open.tries} ${PAIR_TRIES - open.tries === 1 ? 'try' : 'tries'} left.`);
      this.open = null;
      this.store.event('phone', `a pairing code ended after ${PAIR_TRIES} wrong tries`);
      this.store.changed('phones');
      throw new PairError(403, 'Too many wrong tries: that code no longer works. Make a new one on the Mac.');
    }
    this.open = null;
    const label = String(name ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40) || 'iPhone';
    const token = `nvp_${randomBytes(32).toString('base64url')}`;
    const id = Number(this.store.run('INSERT INTO phones (name, token_hash, paired_at) VALUES (?,?,?)', label, hash(token), Date.now()).lastInsertRowid);
    this.store.event('phone', `${label} (#${id}) paired`);
    this.store.changed('phones');
    return { phone: { id, name: label }, token };
  }

  /** The phone a token belongs to, or null. */
  check(token: unknown): PhoneRow | null {
    if (typeof token !== 'string' || !/^nvp_[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const row = this.store.get<PhoneRow>('SELECT * FROM phones WHERE token_hash = ?', hash(token));
    if (!row) return null;
    // to the minute is enough for "last seen", and spares a write on every request
    if (!row.last_seen || Date.now() - row.last_seen > 60_000) this.store.run('UPDATE phones SET last_seen = ? WHERE id = ?', Date.now(), row.id);
    return row;
  }

  list() {
    return this.store.all<Omit<PhoneRow, 'token_hash'> & { push: number }>('SELECT p.id, p.name, p.paired_at, p.last_seen, s.phone_id IS NOT NULL AS push FROM phones p LEFT JOIN push_subs s ON s.phone_id = p.id ORDER BY p.id')
      .map(p => ({ ...p, push: !!p.push }));
  }

  /** Cuts a phone off: its token stops working at once, its open stream closes, and it gets no more notifications. */
  revoke(id: number, by: string): boolean {
    const row = this.store.get<PhoneRow>('SELECT * FROM phones WHERE id = ?', id);
    if (!row) return false;
    this.store.run('DELETE FROM phones WHERE id = ?', id);
    this.store.run('DELETE FROM push_subs WHERE phone_id = ?', id);
    this.store.event('phone', `${row.name} (#${id}) cut off by ${by}`);
    this.store.emit('phone-revoked', id);
    this.store.changed('phones');
    return true;
  }
}

/**
 * What the control center draws, as this phone gets it: the Mac's state, without what its terminals are running, and
 * with this phone's own parts (its name, its notifications, and whether the call that is on is its own).
 */
export function phoneState(h: Harness, nova: Nova, phone: PhoneRow, push?: Push) {
  return phoneStateOf({ h, nova, webFiles: WEB_FILES }, phone, push);
}

/** What the phone listener serves: the control center's files, and the Home Screen app's notifications. Nothing else is read from disk. */
const FILES: Record<string, string> = {
  ...DASHBOARD_FILES,
  // shows notifications; it caches nothing, so the app always comes fresh from the Mac
  '/sw.js': new URL('../web/phone/sw.js', import.meta.url).pathname,
};
/**
 * The page's scripts and styles only from these files, and no connection anywhere else: Nova's and an agent's words are
 * drawn as text, so text an agent copied from a page stays text, and a script that got in anyway could send nothing out.
 */
export const PHONE_CSP = "default-src 'none'; script-src 'self'; worker-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; media-src 'self' blob:; connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** The phone's listener: 127.0.0.1 only, the names in `phone.hosts` (read live, so Settings can add one), and the control center behind a phone's token. */
export function startPhoneServer(h: Harness, nova: Nova, phones: Phones, port: number, more: { settings?: Settings; self?: SelfUpdate } = {}) {
  const d: Deps = { h, nova, phones, settings: more.settings, self: more.self, webFiles: WEB_FILES };
  const body = (req: IncomingMessage, limit: number) => new Promise<any>((resolve, reject) => {
    let s = '';
    req.setEncoding('utf8');
    req.on('data', c => { s += c; if (s.length > limit) { reject(new BodyError('too big')); req.destroy(); } });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch { reject(new BodyError('not JSON')); } });
    req.on('error', reject);
  });
  const isJson = (req: IncomingMessage) => /^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '');

  const server = createServer(async (req, res) => {
    try {
      const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, ...(h.cfg.phone?.hosts ?? [])]);
      if (!hosts.has((req.headers.host ?? '').toLowerCase())) return json(res, 403, { error: 'bad host' });
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': PHONE_CSP, ...SAFE });
        return res.end(dashboardPage('phone', ''));
      }
      if (req.method === 'GET' && FILES[url.pathname]) {
        res.writeHead(200, { 'content-type': typeOf(url.pathname), 'cache-control': 'no-cache', ...SAFE });
        return res.end(readFileSync(FILES[url.pathname]));
      }
      if (!url.pathname.startsWith('/api/')) return json(res, 404, { error: 'not found' });

      if (req.method === 'POST' && url.pathname === '/api/pair') {
        // JSON only, so a page elsewhere can't post a guess with a plain form: that would need a preflight, which gets no answer
        if (!isJson(req)) return json(res, 415, { error: 'send JSON' });
        const b = await body(req, 4_000);
        try { return json(res, 200, phones.pair(b.code, b.name)); } catch (e) { if (e instanceof PairError) return json(res, e.status, { error: e.message }); throw e; }
      }

      const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1], phone = phones.check(token);
      if (!phone) return json(res, 401, { error: NOT_PAIRED });
      const alive = () => !!phones.check(token);

      // this phone's own: its notifications, whether Nova is on its screen, and forgetting itself
      if (['/api/presence', '/api/push', '/api/push/test', '/api/unpair'].includes(url.pathname) && ['POST', 'DELETE'].includes(req.method ?? '')) {
        if (!isJson(req)) return json(res, 415, { error: 'send JSON' });
        if (req.method === 'DELETE' && url.pathname === '/api/push') { phones.push?.unsubscribe(phone.id); return json(res, 200, { on: false }); }
        if (req.method !== 'POST') return json(res, 405, { error: 'not for that method' });
        const b = await body(req, 100_000);
        if (!alive()) return json(res, 401, { error: NOT_PAIRED });
        // "Forget this phone" on the phone itself
        if (url.pathname === '/api/unpair') { phones.revoke(phone.id, `${phone.name} itself`); return json(res, 200, { ok: true }); }
        const push = phones.push;
        if (!push) return json(res, 409, { error: 'Notifications are off on this Mac.' });
        if (url.pathname === '/api/presence') { push.presence(phone.id, b.visible === true); return json(res, 200, { ok: true }); }
        if (url.pathname === '/api/push') {
          try { push.subscribe(phone.id, b.subscription); } catch (e) { if (e instanceof PushError) return json(res, 400, { error: e.message }); throw e; }
          // the phone hears at once; the first notification follows on its own, however slow the push service is
          void push.send({ title: 'Notifications are on', body: `Nova tells ${phone.name} when something needs you, and when Nova or a job has news.`, view: 'needs', tag: 'push-on' }, phone.id).catch(() => {});
          return json(res, 200, { on: true });
        }
        const sent = await push.send({ title: 'A test from Nova', body: 'Notifications reach this phone.', view: 'talk', tag: 'push-test' }, phone.id);
        return json(res, 200, { on: push.has(phone.id), sent });
      }
      // everything else is the control center's, as on the Mac, but for what stays there
      return await serveApi(d, req, res, url, { phone, alive });
    } catch (e) {
      if (e instanceof BodyError) return json(res, 400, { error: e.message });
      json(res, 500, { error: String((e as Error).message ?? e) });
    }
  });
  // a call's sound on ElevenLabs: this phone's socket, opened with the one-time ticket its call's start gave it (no
  // token goes in an address), on this Mac's names, from the phone's own page, and only while the phone is still paired
  server.on('upgrade', (req, socket, head) => callStream(h.calls, req, socket, head, {
    listener: 'phone', hosts: new Set([`127.0.0.1:${port}`, `localhost:${port}`, ...(h.cfg.phone?.hosts ?? [])]),
    phoneAlive: id => !!h.store.get('SELECT id FROM phones WHERE id = ?', id),
  }));
  // phones are extra: a port that is taken costs the phone its listener, never Nova itself
  server.on('error', e => {
    h.store.event('phone', `the phone listener couldn't start on 127.0.0.1:${port}: ${e.message}`);
    console.error(`Phones: couldn't listen on 127.0.0.1:${port}: ${e.message}`);
  });
  server.listen(port, '127.0.0.1');
  return server;
}

class BodyError extends Error {}
