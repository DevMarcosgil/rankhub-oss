// D9 probes: host metrics come from injected fakes (never the test machine), the SMTP
// probe runs against a scripted fake socket — banner/EHLO/QUIT only, and any AUTH or
// MAIL FROM write fails the test. Cache holds within its TTL and refreshes after it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { probeHost, probeSmtp, hostSummary, mailSummary, cachedProbe, _clearProbeCache } from '../src/platform-admin/probes.js';

class FakeSocket extends EventEmitter {
  constructor(script) { super(); this.script = script; this.writes = []; setImmediate(() => this.emit('data', Buffer.from('220 mail.example ESMTP ready\r\n'))); }
  write(s) {
    this.writes.push(s);
    if (/^AUTH|^MAIL FROM/.test(s)) throw new Error(`probe must never send: ${s}`);
    if (s.startsWith('EHLO')) setImmediate(() => this.emit('data', Buffer.from('250-mail.example greets\r\n250-STARTTLS\r\n250 AUTH LOGIN PLAIN\r\n')));
    if (s.startsWith('QUIT')) setImmediate(() => this.emit('data', Buffer.from('221 Bye\r\n')));
    return true;
  }
  end() {}
  destroy() {}
}

test('probeHost: shapes injected disk + ping into a summary', async () => {
  const h = await probeHost({
    statfsImpl: async () => ({ blocks: 1000000, bfree: 1000000, bsize: 4096 }),
    pingImpl: async () => 7,
  });
  assert.equal(h.db.ok, true); assert.equal(h.db.ms, 7);
  assert.equal(h.disk.pct_used, 0); assert.ok(h.disk.total_gb > 3);
  const s = hostSummary(h);
  assert.match(s, /^live · up /); assert.match(s, /DB 7 ms/); assert.match(s, /disk 0% used/);
});

test('probeHost: a failing ping reports the error class, never a guess', async () => {
  const h = await probeHost({ statfsImpl: async () => { throw new Error('no statfs'); }, pingImpl: async () => { const e = new Error('x'); e.code = 'ECONNREFUSED'; throw e; } });
  assert.equal(h.disk, null); assert.equal(h.db.ok, false); assert.equal(h.db.error, 'ECONNREFUSED');
  assert.match(hostSummary(h), /DB error \(ECONNREFUSED\)/);
});

test('probeSmtp: banner + EHLO capabilities, no auth attempted', async () => {
  let sock;
  const r = await probeSmtp({ host: 'mail.example', port: 587, dial: () => { sock = new FakeSocket(); return sock; } });
  assert.equal(r.configured, true); assert.equal(r.reachable, true);
  assert.equal(r.starttls, true); assert.equal(r.auth, 'LOGIN PLAIN');
  assert.match(r.banner, /mail\.example/);
  assert.ok(sock.writes.every((w) => /^(EHLO|QUIT)/.test(w)), `writes were: ${sock.writes.join(',')}`);
  assert.match(mailSummary(r), /server reachable/);
  assert.match(mailSummary(r), /auth not probed/);
});

test('probeSmtp: refused connection reports its class; unconfigured short-circuits', async () => {
  const refused = await probeSmtp({ host: 'mail.example', port: 587, dial: () => { const s = new EventEmitter(); s.write = () => true; s.end = () => {}; s.destroy = () => {}; setImmediate(() => s.emit('error', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }))); return s; } });
  assert.equal(refused.reachable, false); assert.equal(refused.error, 'ECONNREFUSED');
  assert.match(mailSummary(refused), /unreachable \(ECONNREFUSED\)/);
  const none = await probeSmtp({ host: '', port: 587 });
  assert.equal(none.configured, false);
  assert.match(mailSummary(none), /not configured/);
});

test('cachedProbe: one run inside the TTL, a second after it', async () => {
  _clearProbeCache();
  let runs = 0;
  const fn = async () => { runs += 1; return runs; };
  assert.equal(await cachedProbe('k', 60_000, fn), 1);
  assert.equal(await cachedProbe('k', 60_000, fn), 1);
  assert.equal(await cachedProbe('k', 0, fn), 2);
  _clearProbeCache();
});
