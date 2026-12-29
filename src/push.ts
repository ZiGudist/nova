// Notifications on the owner's phones, by Web Push: what the Mac app notifies about, sent through the phone's push service
// (Apple's, for an iPhone) to each paired phone that turned them on. A payload is encrypted for that phone (RFC 8291),
// so the push service can't read it, and each request is signed with Nova's own key (VAPID, RFC 8292). Only a paired
// phone can register, only real push services are ever called, and the private key stays in Nova's home.
import { createCipheriv, createECDH, createPrivateKey, createPublicKey, generateKeyPairSync, hkdfSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Harness } from './harness.ts';
import { heldBy, noteHeld } from './contexts.ts';

const b64 = (b: Buffer) => b.toString('base64url');
const unb64 = (s: string) => Buffer.from(s, 'base64url');
const fixed32 = (s: string) => { const b = unb64(s); return Buffer.concat([Buffer.alloc(32 - b.length), b]); };

/** Nova's push key pair, made once and kept in its home beside the token. The public key goes to phones as it is. */
export function loadPushKeys(home: string): { publicKey: string; privateKey: KeyObject } {
  const path = join(home, 'push-key.json');
  if (!existsSync(path)) writeFileSync(path, JSON.stringify(generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'jwk' })), { mode: 0o600 });
  const privateKey = createPrivateKey({ key: JSON.parse(readFileSync(path, 'utf8')), format: 'jwk' });
  const jwk = createPublicKey(privateKey).export({ format: 'jwk' });
  return { publicKey: b64(Buffer.concat([Buffer.from([4]), fixed32(jwk.x!), fixed32(jwk.y!)])), privateKey };
}

/**
 * A payload encrypted for one subscription (aes128gcm, one record): only the phone holding the subscription's keys
 * can read it. `fixed` pins the salt and Nova's one-time key, for the RFC's worked example only.
 */
export function encrypt(payload: Buffer, p256dh: string, auth: string, fixed?: { salt: Buffer; privateKey: Buffer }): Buffer {
  const phoneKey = unb64(p256dh);
  const ecdh = createECDH('prime256v1');
  if (fixed) ecdh.setPrivateKey(fixed.privateKey); else ecdh.generateKeys();
  const ours = ecdh.getPublicKey();
  const ikm = Buffer.from(hkdfSync('sha256', ecdh.computeSecret(phoneKey), unb64(auth), Buffer.concat([Buffer.from('WebPush: info\0'), phoneKey, ours]), 32));
  const salt = fixed?.salt ?? randomBytes(16);
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const sealed = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([ours.length]), ours, sealed]);
}

/** The push services Nova will call: Apple's for an iPhone, and Google's, Mozilla's and Microsoft's for other browsers. */
const PUSH_HOSTS = [/(^|\.)push\.apple\.com$/, /^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/];
/** A subscription's endpoint, if it is https on a real push service; anything else would let a phone make Nova call any address. */
export function pushEndpoint(s: unknown): string | null {
  try {
    const u = new URL(String(s));
    return u.protocol === 'https:' && !u.port && !u.username && !u.password && PUSH_HOSTS.some(r => r.test(u.hostname)) ? u.href : null;
  } catch { return null; }
}

/** Where a tapped notification opens the control center on the phone: Talk, Needs you, or one of its pages. */
export type NoticeView = 'talk' | 'needs' | 'home' | 'board' | 'tasks' | 'pulls' | 'projects' | 'map' | 'news' | 'activity' | 'settings';
export interface Notice { title: string; body: string; view: NoticeView; tag: string; urgent?: boolean }
interface SubRow { phone_id: number; endpoint: string; p256dh: string; auth: string; at: number }
export class PushError extends Error {}

/** True inside the quiet hours, including a window that runs past midnight (23:00 to 08:00), in the Mac's own time. */
export function quietNow(q: { start: string; end: string } | undefined, now = new Date()): boolean {
  const min = (t: string) => { const [h, m] = t.split(':').map(Number); return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null; };
  const s = q ? min(q.start) : null, e = q ? min(q.end) : null;
  if (s === null || e === null || s === e) return false;
  const m = now.getHours() * 60 + now.getMinutes();
  return s < e ? m >= s && m < e : m >= s || m < e;
}

export class Push {
  private h: Harness;
  readonly keys: { publicKey: string; privateKey: KeyObject };
  /** Phones that said, within the last 45 s, that Nova is on their screen: they see it there, so they get no pushes. */
  private looking = new Map<number, number>();
  /** One signed token per push service, renewed an hour before it ends (Apple asks for no more than one an hour). */
  private jwts = new Map<string, { value: string; until: number }>();
  /** How a request leaves, and how long changes gather before a look; tests replace both. */
  post: (url: string, init: RequestInit) => Promise<Response> = (url, init) => fetch(url, init);
  gather = 1000;

  constructor(h: Harness) {
    this.h = h;
    this.keys = loadPushKeys(h.home);
  }

  subscribe(phoneId: number, sub: any): void {
    const endpoint = pushEndpoint(sub?.endpoint);
    if (!endpoint) throw new PushError("That isn't a push service Nova sends to.");
    const p256dh = String(sub?.keys?.p256dh ?? ''), auth = String(sub?.keys?.auth ?? '');
    // a key Nova couldn't encrypt for is refused now, not at the first notification
    try {
      if (unb64(auth).length !== 16) throw new Error('auth');
      const trial = createECDH('prime256v1');
      trial.generateKeys();
      trial.computeSecret(unb64(p256dh));
    } catch { throw new PushError("The subscription's keys aren't valid."); }
    this.h.store.run('INSERT INTO push_subs (phone_id, endpoint, p256dh, auth, at) VALUES (?,?,?,?,?) ON CONFLICT(phone_id) DO UPDATE SET endpoint = excluded.endpoint, p256dh = excluded.p256dh, auth = excluded.auth, at = excluded.at', phoneId, endpoint, p256dh, auth, Date.now());
    this.h.store.event('push', `notifications on for phone #${phoneId}`);
    this.h.store.changed('phones');
  }
  unsubscribe(phoneId: number): boolean {
    const gone = Number(this.h.store.run('DELETE FROM push_subs WHERE phone_id = ?', phoneId).changes) > 0;
    if (gone) { this.h.store.event('push', `notifications off for phone #${phoneId}`); this.h.store.changed('phones'); }
    return gone;
  }
  has(phoneId: number): boolean { return !!this.h.store.get('SELECT 1 FROM push_subs WHERE phone_id = ?', phoneId); }
  presence(phoneId: number, visible: boolean) { if (visible) this.looking.set(phoneId, Date.now()); else this.looking.delete(phoneId); }

  /** The Authorization header for one push service: a token signed with Nova's key, for 12 hours. */
  vapid(endpoint: string, now = Date.now()): string {
    const aud = new URL(endpoint).origin;
    let t = this.jwts.get(aud);
    if (!t || t.until - now < 3_600_000) {
      const exp = Math.floor(now / 1000) + 12 * 3600;
      const p = this.h.cfg.phone;
      // Apple wants a URL or a mailto: address it could reach
      const sub = p?.contact ?? (p?.hosts[0] ? `https://${p.hosts[0]}` : 'https://nova.invalid');
      const unsigned = `${b64(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })))}.${b64(Buffer.from(JSON.stringify({ aud, exp, sub })))}`;
      t = { value: `${unsigned}.${b64(sign('sha256', Buffer.from(unsigned), { key: this.keys.privateKey, dsaEncoding: 'ieee-p1363' }))}`, until: exp * 1000 };
      this.jwts.set(aud, t);
    }
    return `vapid t=${t.value}, k=${this.keys.publicKey}`;
  }

  /** Sends one notice to one phone, or to every phone with notifications on that isn't looking at Nova right now. */
  async send(notice: Notice, phoneId?: number): Promise<number> {
    const h = this.h;
    const subs = phoneId ? h.store.all<SubRow>('SELECT * FROM push_subs WHERE phone_id = ?', phoneId) : h.store.all<SubRow>('SELECT * FROM push_subs');
    const badge = h.approvals.pending().length + h.objectives.waiting().length;
    const payload = Buffer.from(JSON.stringify({ title: notice.title, body: notice.body.slice(0, 240), view: notice.view, tag: notice.tag, badge }));
    let sent = 0;
    for (const s of subs) {
      if (!phoneId && Date.now() - (this.looking.get(s.phone_id) ?? 0) < 45_000) continue;
      const name = h.store.get<{ name: string }>('SELECT name FROM phones WHERE id = ?', s.phone_id)?.name ?? `phone #${s.phone_id}`;
      try {
        const r = await this.post(s.endpoint, {
          method: 'POST',
          headers: { TTL: String(notice.urgent ? 86_400 : 6 * 3600), Urgency: notice.urgent ? 'high' : 'normal', 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', Authorization: this.vapid(s.endpoint) },
          body: new Uint8Array(encrypt(payload, s.p256dh, s.auth)),
          signal: AbortSignal.timeout(15_000),
        });
        if (r.status === 404 || r.status === 410) {
          h.store.run('DELETE FROM push_subs WHERE phone_id = ?', s.phone_id);
          h.store.event('push', `${name}'s notifications ended: its push service no longer knows it (${r.status}). Turn them on again on the phone.`);
          h.store.changed('phones');
        } else if (r.status >= 300) {
          h.store.event('push', `a notification to ${name} failed: ${r.status} ${(await r.text().catch(() => '')).slice(0, 200)}`);
        } else sent++;
      } catch (e) { h.store.event('push', `a notification to ${name} failed: ${(e as Error).message}`); }
    }
    return sent;
  }

  /**
   * What reaches the phone since the last look follows attention, as the board decides it: what needs the owner (approvals,
   * work to start, pull requests to merge, drafted comments, Nova's questions to them) at any hour; and outside quiet hours
   * failures, Nova's briefs, Nova's replies in turns the owner started, and pull request lines (spoken as 'watcher': standing
   * merge orders). During Focus on one context, such a line about another context's project waits for the owner's next brief. Work merely starting or finishing is on
   * the board, not in their pocket.
   */
  watch() {
    const h = this.h;
    const look = () => {
      const jobs = h.store.all<{ id: number; status: string; title: string; project: string; status_line: string | null }>('SELECT id, status, title, project, status_line FROM jobs WHERE practice IS NULL ORDER BY id DESC LIMIT 40');
      return {
        approvals: h.approvals.pending(), objectives: h.objectives.waiting(), ready: h.pulls.ready(), drafts: h.pulls.drafts(),
        jobs: new Map(jobs.map(j => [j.id, j])), chat: h.store.get<{ id: number }>('SELECT max(id) id FROM chat')?.id ?? 0,
        // work that started by itself, by the owner's countdown, in the last hours
        started: h.store.all<{ id: number; project: string; title: string; notice: string | null }>("SELECT id, project, title, notice FROM objectives WHERE decided_by = 'the countdown' AND decided_at > ? AND practice IS NULL", Date.now() - 6 * 3600_000),
      };
    };
    let last = look(), timer: NodeJS.Timeout | null = null;
    const label = (p: string) => h.cfg.projects[p]?.label ?? p;
    const check = () => {
      timer = null;
      const now = look(), was = last;
      last = now;
      if (!h.store.get('SELECT 1 FROM push_subs')) return;
      const out: Notice[] = [];
      // what waits on the owner is never held for quiet hours
      const asked = new Set(was.approvals.map(a => a.id));
      for (const a of now.approvals) if (!asked.has(a.id)) out.push({ title: `Approval #${a.id} needs you`, body: `${a.agent}: ${a.summary}`, view: 'needs', tag: `approval-${a.id}`, urgent: true });
      const proposed = new Set(was.objectives.map(o => o.id));
      // a card on the countdown starts by itself: its notice comes when it does, below, not a call to start it
      for (const o of now.objectives) if (!proposed.has(o.id) && !o.starts_at) out.push({ title: `Ready to start: objective #${o.id}`, body: `${label(o.project)} from ${o.base}: ${o.title}`, view: 'needs', tag: `objective-${o.id}`, urgent: true });
      const green = new Set(was.ready.map(r => `${r.project}#${r.number}@${r.headOid}`));
      for (const r of now.ready) if (!green.has(`${r.project}#${r.number}@${r.headOid}`)) out.push({ title: `Ready to merge: #${r.number}`, body: `${r.label}: ${r.title}. It merges into ${r.base} when you say so.`, view: 'needs', tag: `ready-${r.project}-${r.number}`, urgent: true });
      const drafted = new Set(was.drafts.map(d => d.id));
      for (const d of now.drafts) if (!drafted.has(d.id)) out.push({ title: 'A comment waits for you', body: `For ${d.author ?? 'a contributor'}'s pull request #${d.pr}. It goes out only if you post it.`, view: 'needs', tag: `draft-${d.id}`, urgent: true });
      const said = h.store.all<{ id: number; who: string; text: string; kind: string | null; choices: string | null; project: string | null }>("SELECT id, who, text, kind, choices, project FROM chat WHERE id > ? AND who IN ('nova', 'watcher') ORDER BY id", was.chat);
      // a decision Nova put to the owner outside a conversation of theirs (a lead's question with options, say) waits on them too;
      // one that asks about an approval is that approval's push, above
      for (const c of said.filter(x => x.who === 'nova' && x.choices && x.kind !== 'reply' && !(JSON.parse(x.choices) as { approval?: number }).approval)) out.push({ title: 'Nova asks you', body: (JSON.parse(c.choices!) as { question: string }).question, view: 'talk', tag: `chat-${c.id}`, urgent: true });
      if (!quietNow(h.cfg.quietHours)) {
        for (const [id, j] of now.jobs) {
          const before = was.jobs.get(id);
          if (before && before.status !== j.status && j.status === 'failed') out.push({ title: `Job ${id} failed`, body: `${label(j.project)}: ${j.title}${j.status_line ? `. ${j.status_line}` : ''}`, view: 'board', tag: `job-failed-${id}` });
        }
        // work that started by itself: what it does, in Nova's own words (STE100), and how to stop it
        const begun = new Set(was.started.map(o => o.id));
        for (const o of now.started) if (!begun.has(o.id)) out.push({ title: 'Nova started work', body: `${o.notice ?? `Nova started work on ${label(o.project)}: ${o.title.slice(0, 120)}.`} To stop it, say "stop ${o.id}".`, view: 'board', tag: `started-${o.id}` });
        for (const c of said.filter(x => x.who === 'nova' && x.kind === 'brief')) out.push({ title: "Nova's brief", body: c.text.replace(/\*\*/g, ''), view: 'talk', tag: `chat-${c.id}` });
        // Nova's latest reply in a turn the owner started, and every git watcher's answer
        const nova = said.filter(c => c.who === 'nova' && c.kind === 'reply').at(-1);
        if (nova) out.push({ title: 'Nova', body: nova.text.replace(/\*\*/g, ''), view: 'talk', tag: `chat-${nova.id}` });
        for (const c of said.filter(x => x.who === 'watcher')) {
          const focus = heldBy(h, c.project);
          if (focus) { noteHeld(h, c.id, focus); continue; }
          const by = /^([^:]{1,48}):\s*/.exec(c.text);
          out.push({ title: by ? by[1] : 'Git watcher', body: by ? c.text.slice(by[0].length) : c.text, view: 'talk', tag: `chat-${c.id}` });
        }
      }
      // a burst stays a few notifications: the first three, then one line for the rest
      const batch = out.length > 4 ? [...out.slice(0, 3), { title: `${out.length - 3} more from Nova`, body: out.slice(3).map(n => n.title).join(' · '), view: out.slice(3).some(n => n.urgent) ? 'needs' : 'board', tag: 'more', urgent: out.slice(3).some(n => n.urgent) } as Notice] : out;
      for (const n of batch) void this.send(n).catch(e => h.store.event('push', `notifications failed: ${(e as Error).message}`));
    };
    h.store.on('changed', () => { if (!timer) timer = setTimeout(check, this.gather); });
  }
}
