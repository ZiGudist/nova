// The server side of a WebSocket (RFC 6455), for the one socket a page opens to Nova: a call's sound on ElevenLabs.
// Node has a WebSocket client but no server, so this takes the HTTP upgrade itself. It speaks only what a browser's
// WebSocket sends: masked frames, whole or in pieces, text or binary, with ping, pong and close. No extensions, no
// subprotocols. A frame or message past its size, a page sending faster than its bucket refills, and anything malformed
// close the socket; so does a page that goes quiet.
import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
/** What may wait to go out to a page that reads nothing: past it, the page is let go. */
const QUEUED_MAX = 1 << 20;

export interface WsLimits {
  /** The largest frame a page may send, and the largest message once its pieces are joined. */
  maxFrame: number;
  maxMessage: number;
  /** A bucket of bytes and one of frames: each holds `burstSec` seconds' worth, refilled at the rate given. */
  bytesPerSec: number;
  framesPerSec: number;
  burstSec: number;
  /** A page that sends nothing this long is closed. */
  idleMs: number;
}

/** Turns an upgrade away with a plain HTTP status, before any socket exists. */
export function refuseUpgrade(socket: Duplex, status: number, text: string) {
  try { socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch { /* already gone */ }
  setTimeout(() => socket.destroy(), 1_000).unref?.();
}

/** Takes an upgrade a browser's WebSocket asked for, or turns it away (400) when it isn't one. */
export function acceptWebSocket(req: IncomingMessage, socket: Duplex, head: Buffer, limits: WsLimits): WsConn | null {
  const key = req.headers['sec-websocket-key'];
  const asked = req.method === 'GET' && /^websocket$/i.test(String(req.headers.upgrade ?? '')) && /(^|,)\s*upgrade\s*(,|$)/i.test(String(req.headers.connection ?? ''))
    && req.headers['sec-websocket-version'] === '13' && typeof key === 'string' && /^[A-Za-z0-9+/]{22}==$/.test(key);
  if (!asked) { refuseUpgrade(socket, 400, 'Bad Request'); return null; }
  const accept = createHash('sha1').update(key + GUID).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  return new WsConn(socket, limits, head);
}

/** A close code a page may send. */
const closeCode = (c: number) => (c >= 1000 && c <= 1003) || (c >= 1007 && c <= 1011) || (c >= 3000 && c <= 4999);

export class WsConn {
  /** A binary message from the page. Text messages are dropped: a page sends Nova nothing but sound. */
  onbinary: ((data: Buffer) => void) | null = null;
  /** The socket is gone, with the code and words of its close. */
  onclose: ((code: number, why: string) => void) | null = null;
  closed = false;
  private socket: Duplex;
  private limits: WsLimits;
  private buf: Buffer = Buffer.alloc(0);
  private frag: { op: number; parts: Buffer[]; size: number } | null = null;
  private sentClose = false;
  private bytes: number;
  private frames: number;
  private filled = Date.now();
  private idle: NodeJS.Timeout | null = null;
  private wait: NodeJS.Timeout | null = null;

  constructor(socket: Duplex, limits: WsLimits, head?: Buffer) {
    this.socket = socket;
    this.limits = limits;
    this.bytes = limits.bytesPerSec * limits.burstSec;
    this.frames = limits.framesPerSec * limits.burstSec;
    (socket as Duplex & { setNoDelay?: (on: boolean) => void }).setNoDelay?.(true);
    socket.on('data', (d: Buffer) => this.feed(d));
    socket.on('error', () => this.gone(1006, 'the connection failed'));
    socket.on('close', () => this.gone(1006, 'the connection dropped'));
    this.touch();
    if (head?.length) this.feed(head);
  }

  sendBinary(data: Buffer | Uint8Array) { this.frame(0x2, Buffer.from(data.buffer, data.byteOffset, data.byteLength)); }
  sendText(text: string) { this.frame(0x1, Buffer.from(text, 'utf8')); }
  /** Closes it: the page is told why, and has a moment to answer before the connection goes. */
  close(code = 1000, why = '') {
    if (this.closed || this.sentClose) return;
    this.sentClose = true;
    const words = Buffer.from(why.slice(0, 100), 'utf8').subarray(0, 120);
    const p = Buffer.alloc(2 + words.length);
    p.writeUInt16BE(code, 0);
    words.copy(p, 2);
    this.frame(0x8, p, true);
    this.wait = setTimeout(() => this.finish(code, why), 2_000);
    this.wait.unref?.();
  }

  private touch() {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.close(1001, 'nothing came'), this.limits.idleMs);
    this.idle.unref?.();
  }
  private frame(op: number, payload: Buffer, closing = false) {
    if (this.closed || (this.sentClose && !closing)) return;
    if (this.socket.writableLength > QUEUED_MAX) return this.finish(1008, 'the page reads nothing');
    const n = payload.length, head = n < 126 ? Buffer.alloc(2) : n < 65_536 ? Buffer.alloc(4) : Buffer.alloc(10);
    head[0] = 0x80 | op;
    if (n < 126) head[1] = n;
    else if (n < 65_536) { head[1] = 126; head.writeUInt16BE(n, 2); }
    else { head[1] = 127; head.writeUInt32BE(0, 2); head.writeUInt32BE(n, 6); }
    try { this.socket.write(Buffer.concat([head, payload])); } catch { this.gone(1006, 'the connection failed'); }
  }
  /**
   * Closes it for something the page did wrong: nothing more of what it sends is read, and it gets no more time than it
   * takes to say why, however much more it sends.
   */
  private fail(code: number, why: string): false {
    if (this.failed) return false;
    this.failed = true;
    this.buf = Buffer.alloc(0);
    this.close(code, why);
    if (this.wait) clearTimeout(this.wait);
    this.wait = setTimeout(() => this.finish(code, why), 200);
    this.wait.unref?.();
    return false;
  }
  private failed = false;
  private finish(code: number, why: string) {
    if (this.closed) return;
    this.closed = true;
    if (this.idle) clearTimeout(this.idle);
    if (this.wait) clearTimeout(this.wait);
    try { this.socket.end(); } catch { /* already gone */ }
    setTimeout(() => this.socket.destroy(), 500).unref?.();
    this.onclose?.(code, why);
  }
  private gone(code: number, why: string) {
    if (this.closed) return;
    this.closed = true;
    if (this.idle) clearTimeout(this.idle);
    if (this.wait) clearTimeout(this.wait);
    this.socket.destroy();
    this.onclose?.(code, why);
  }

  private feed(d: Buffer) {
    if (this.closed || this.failed) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    while (!this.closed && !this.failed && this.take()) { /* one frame at a time */ }
  }
  /** Takes the next whole frame off what came: false when more must come first, or it failed. */
  private take(): boolean {
    const b = this.buf;
    if (b.length < 2) return false;
    const fin = (b[0] & 0x80) !== 0, op = b[0] & 0x0f;
    if (b[0] & 0x70) return this.fail(1002, 'reserved bits are set');
    if (!(b[1] & 0x80)) return this.fail(1002, "a page's frame must be masked");
    let len = b[1] & 0x7f, at = 2;
    if (len === 126) { if (b.length < 4) return false; len = b.readUInt16BE(2); at = 4; }
    else if (len === 127) { if (b.length < 10) return false; if (b.readUInt32BE(2) !== 0) return this.fail(1009, 'that frame is too large'); len = b.readUInt32BE(6); at = 10; }
    const control = op >= 0x8;
    if (control && (!fin || len > 125)) return this.fail(1002, 'a control frame in pieces or too long');
    if (!control && len > this.limits.maxFrame) return this.fail(1009, 'that frame is too large');
    if (b.length < at + 4 + len) return false;
    const mask = b.subarray(at, at + 4), data = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) data[i] = b[at + 4 + i] ^ mask[i & 3];
    this.buf = b.subarray(at + 4 + len);
    this.handle(fin, op, data);
    return true;
  }
  private handle(fin: boolean, op: number, data: Buffer) {
    this.touch();
    // once Nova has said goodbye, only the page's own goodbye is read: no more sound goes on
    if (this.sentClose && op !== 0x8) return;
    if (op === 0x8) {
      let code = 1005, why = '';
      if (data.length === 1) return void this.fail(1002, 'a close frame cut short');
      if (data.length >= 2) {
        code = data.readUInt16BE(0);
        why = data.subarray(2).toString('utf8');
        if (!closeCode(code)) return void this.fail(1002, 'not a close code');
      }
      // the close is answered with its own code, then the connection goes
      if (!this.sentClose) { this.sentClose = true; const p = Buffer.alloc(2); p.writeUInt16BE(code === 1005 ? 1000 : code, 0); this.frame(0x8, p, true); }
      return this.finish(code, why);
    }
    if (op === 0x9) return this.frame(0xa, data);
    if (op === 0xa) return;
    if (op !== 0x0 && op !== 0x1 && op !== 0x2) return void this.fail(1002, 'an unknown kind of frame');
    if (!this.spend(data.length)) return;
    if (op === 0x0) {
      if (!this.frag) return void this.fail(1002, 'a piece of no message');
      this.frag.parts.push(data);
      this.frag.size += data.length;
      if (this.frag.size > this.limits.maxMessage) return void this.fail(1009, 'that message is too large');
      if (!fin) return;
      const { op: first, parts } = this.frag;
      this.frag = null;
      return this.deliver(first, Buffer.concat(parts));
    }
    if (this.frag) return void this.fail(1002, 'a new message inside an unfinished one');
    if (!fin) { this.frag = { op, parts: [data], size: data.length }; return; }
    this.deliver(op, data);
  }
  /** A frame of `n` bytes from the buckets: false, and closed, when the page sends faster than they refill. */
  private spend(n: number): boolean {
    const l = this.limits, now = Date.now(), s = (now - this.filled) / 1000;
    this.filled = now;
    this.bytes = Math.min(l.bytesPerSec * l.burstSec, this.bytes + s * l.bytesPerSec) - n;
    this.frames = Math.min(l.framesPerSec * l.burstSec, this.frames + s * l.framesPerSec) - 1;
    if (this.bytes < 0 || this.frames < 0) return this.fail(1008, 'too much, too fast');
    return true;
  }
  private deliver(op: number, data: Buffer) {
    if (op === 0x2) this.onbinary?.(data);
  }
}
