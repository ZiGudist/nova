import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encrypt, loadPushKeys, Push, pushEndpoint, quietNow } from '../src/push.ts';

const unb64 = (s: string) => Buffer.from(s, 'base64url');

test("encryption matches RFC 8291's worked example byte for byte", () => {
  // RFC 8291, Appendix A: the push service and the phone see exactly this body
  const body = encrypt(Buffer.from('When I grow up, I want to be a watermelon'),
    'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', 'BTBZMqHH6r4Tts7J_aSIgg',
    { salt: unb64('DGv6ra1nlYgDCS1FRnbzlw'), privateKey: unb64('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw') });
  assert.equal(body.toString('base64url'), 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
});

test("Nova's push key is made once, kept where only Nova reads it, and the same after a restart", () => {
  const home = mkdtempSync(join(tmpdir(), 'nova-push-key-'));
  const first = loadPushKeys(home);
  assert.equal(statSync(join(home, 'push-key.json')).mode & 0o777, 0o600);
  assert.equal(unb64(first.publicKey).length, 65);
  assert.equal(unb64(first.publicKey)[0], 4);
  assert.equal(loadPushKeys(home).publicKey, first.publicKey);
});

test('each push is signed with a VAPID token for that push service, at most 12 hours long and reused within the hour', () => {
  const home = mkdtempSync(join(tmpdir(), 'nova-push-vapid-'));
  const push = new Push({ home, cfg: { phone: { port: 4748, hosts: ['mac.tail1234.ts.net'] } } } as any);
  const now = Date.now();
  const header = push.vapid('https://web.push.apple.com/QGabc', now);
  const m = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header)!;
  assert.ok(m, header);
  assert.equal(m[4], push.keys.publicKey);
  const point = unb64(m[4]);
  const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') }, format: 'jwk' });
  assert.ok(verify('sha256', Buffer.from(`${m[1]}.${m[2]}`), { key, dsaEncoding: 'ieee-p1363' }, unb64(m[3])), 'signed with the key the phone subscribed with');
  assert.deepEqual(JSON.parse(unb64(m[1]).toString()), { typ: 'JWT', alg: 'ES256' });
  const claims = JSON.parse(unb64(m[2]).toString());
  assert.equal(claims.aud, 'https://web.push.apple.com');
  assert.equal(claims.sub, 'https://mac.tail1234.ts.net', "Apple wants a URL or mailto: it can reach: the phone's address");
  assert.ok(claims.exp * 1000 > now && claims.exp * 1000 <= now + 24 * 3_600_000, 'Apple refuses a token valid for more than a day');
  assert.equal(push.vapid('https://web.push.apple.com/QGother', now + 60_000), header, 'one token per push service, not one per push');
  assert.notEqual(push.vapid('https://web.push.apple.com/QGabc', now + 11.5 * 3_600_000), header, 'renewed in its last hour');
  assert.notEqual(push.vapid('https://fcm.googleapis.com/fcm/send/x', now), header, 'another service gets its own');
});

test('Nova sends only to real push services, over https on the standard port', () => {
  for (const ok of ['https://web.push.apple.com/QGuRHdhFv5', 'https://api.push.apple.com/3/x', 'https://fcm.googleapis.com/fcm/send/abc', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://wns2-par02p.notify.windows.com/w/?token=x']) assert.ok(pushEndpoint(ok), ok);
  for (const bad of ['http://web.push.apple.com/x', 'https://web.push.apple.com:8443/x', 'https://web.push.apple.com.evil.example/x', 'https://evilpush.apple.com.example/x', 'https://notpush.apple.com.evil/x', 'https://127.0.0.1/x', 'https://localhost/x', 'https://user:pw@web.push.apple.com/x', 'https://evil.example/web.push.apple.com', 'javascript:alert(1)', '', null]) assert.equal(pushEndpoint(bad), null, String(bad));
});

test('quiet hours hold in the Mac\'s own time, including a window across midnight', () => {
  const at = (h: number, m = 0) => new Date(2026, 9, 31, h, m);
  const night = { start: '23:00', end: '08:00' };
  assert.equal(quietNow(night, at(23, 30)), true);
  assert.equal(quietNow(night, at(7, 59)), true);
  assert.equal(quietNow(night, at(8, 0)), false);
  assert.equal(quietNow({ start: '13:00', end: '14:00' }, at(13, 30)), true);
  assert.equal(quietNow({ start: '13:00', end: '14:00' }, at(14, 30)), false);
  assert.equal(quietNow(undefined, at(3)), false);
  assert.equal(quietNow({ start: '09:00', end: '09:00' }, at(9)), false);
});
