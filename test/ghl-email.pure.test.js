// GHL parity lane 12: the pure rules (spintax, UTM, Smart Send, A/B, bounces, health, warmup, address checks, sending-domain
// DNS) and the countdown image (a GIF decoded here and compared pixel for pixel). No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as R from '../src/crm/email-rules.js';
import { renderCountdown, drawFrame, parts, sizeFor, drawable } from '../src/crm/countdown-gif.js';
import { remainingFor, normalizeTimer, embedSnippets } from '../src/crm/countdown-rules.js';

// ------------------------------------------------------------------ spintax
test('spintax picks one option per group, the same for the same seed, and leaves merge fields alone', () => {
  const t = '{Hi|Hello|Hey} {{contact.first_name}}, {Good {morning|day}|Welcome}!';
  const a = R.spin(t, 'contact-1');
  assert.equal(R.spin(t, 'contact-1'), a, 'stable per seed');
  assert.match(a, /^(Hi|Hello|Hey) \{\{contact\.first_name\}\}, (Good (morning|day)|Welcome)!$/);
  const seen = new Set(); for (let i = 0; i < 60; i++) seen.add(R.spin('{A|B|C}', `s${i}`));
  assert.deepEqual([...seen].sort(), ['A', 'B', 'C'], 'every option is reachable');
  assert.equal(R.spin('no groups {{x|y}} here {single}', 's'), 'no groups {{x|y}} here {single}', 'double braces and single options are text');
  assert.equal(R.hasSpintax('{a|b}'), true); assert.equal(R.hasSpintax('{{a|b}}'), false); assert.equal(R.hasSpintax('plain'), false);
});

// ------------------------------------------------------------------ UTM
test('UTM tags are added to web links only, never over a value already there, and bad values are refused', () => {
  const utm = R.parseUtm({ source: 'newsletter', medium: 'email', campaign: 'spring sale' });
  assert.deepEqual(utm, { source: 'newsletter', medium: 'email', campaign: 'spring sale' });
  assert.equal(R.addUtm('https://example.com/a?x=1', utm), 'https://example.com/a?x=1&utm_source=newsletter&utm_medium=email&utm_campaign=spring+sale');
  assert.equal(R.addUtm('https://example.com/?utm_source=keep', utm), 'https://example.com/?utm_source=keep&utm_medium=email&utm_campaign=spring+sale');
  assert.equal(R.addUtm('mailto:a@b.co', utm), 'mailto:a@b.co');
  assert.equal(R.addUtm('https://example.com/', {}), 'https://example.com/');
  assert.throws(() => R.parseUtm({ source: 'bad&value=1' }), /UTM source/);
  assert.deepEqual(R.parseUtm({}), {}); assert.deepEqual(R.parseUtm(''), {});
});

// ------------------------------------------------------------------ Smart Send
test('Smart Send follows the busiest open hour in the workspace time zone, skips quiet hours, and says when it has no data', () => {
  // 08:00 New York in October = 12:00 UTC (EDT, UTC-4)
  const stamps = [];
  for (let i = 0; i < 6; i++) stamps.push(new Date(Date.UTC(2026, 9, 5 + i, 18, 10))); // 14:xx New York
  for (let i = 0; i < 2; i++) stamps.push(new Date(Date.UTC(2026, 9, 5 + i, 13, 5))); // 09:xx New York
  const r = R.bestSendHour(stamps, { tz: 'America/New_York' });
  assert.equal(r.hour, 14); assert.equal(r.basis, 'engagement'); assert.equal(r.samples, 8);
  const few = R.bestSendHour(stamps.slice(0, 3), { tz: 'America/New_York' });
  assert.equal(few.basis, 'default'); assert.equal(few.hour, 10);
  // the busiest hour (23:xx) is inside quiet hours 21:00-08:00, so the next best hour wins
  const night = []; for (let i = 0; i < 9; i++) night.push(new Date(Date.UTC(2026, 9, 6, 3, i))); // 23:xx New York
  for (let i = 0; i < 4; i++) night.push(new Date(Date.UTC(2026, 9, 6, 16, i))); // 12:xx
  assert.equal(R.bestSendHour(night, { tz: 'America/New_York' }).hour, 12);
  const now = new Date(Date.UTC(2026, 9, 19, 15, 0)); // 11:00 New York
  assert.equal(R.nextAtHour(now, 14, 'America/New_York').toISOString(), '2026-10-19T18:00:00.000Z');
  assert.equal(R.nextAtHour(now, 9, 'America/New_York').toISOString(), '2026-10-20T13:00:00.000Z', 'already past today, so tomorrow');
});

// ------------------------------------------------------------------ A/B
test('A/B tests: settings are validated, the split is stable and covers every variant, the winner is the best rate', () => {
  const ab = R.parseAb({ variants: 'Spring sale\nBig spring sale', test_pct: '20', wait_hours: '4', winner_by: 'clicks' });
  assert.deepEqual(ab, { variants: ['Spring sale', 'Big spring sale'], test_pct: 20, wait_hours: 4, winner_by: 'clicks' });
  assert.equal(R.parseAb({ variants: '' }), null, 'no subjects typed means no test');
  assert.throws(() => R.parseAb({ variants: 'only one' }), /needs 2 or 3/);
  assert.throws(() => R.parseAb({ variants: 'a\nA' }), /must differ/);
  assert.throws(() => R.parseAb({ variants: 'a\nb', test_pct: '80' }), /Test group/);
  assert.throws(() => R.parseAb({ variants: 'a\nb', wait_hours: '0' }), /Wait/);
  const ids = Array.from({ length: 100 }, (_, i) => i + 1);
  const s1 = R.assignAb(ids, ab); const s2 = R.assignAb(ids, ab);
  assert.equal(s1.test.size, 20); assert.equal(s1.rest.length, 80);
  assert.deepEqual([...s1.test], [...s2.test], 'same split every time');
  const per = [0, 0]; for (const v of s1.test.values()) per[v]++;
  assert.deepEqual(per, [10, 10]);
  assert.equal(new Set([...s1.test.keys(), ...s1.rest]).size, 100, 'nobody twice');
  assert.equal(R.assignAb([1, 2, 3], ab).test.size, 0, 'too few people to test');
  const w = R.pickWinner([{ variant: 0, sent: 10, opens: 3, clicks: 1 }, { variant: 1, sent: 10, opens: 5, clicks: 0 }], 'opens');
  assert.equal(w.winner, 1);
  assert.equal(R.pickWinner([{ variant: 0, sent: 10, opens: 3, clicks: 1 }, { variant: 1, sent: 10, opens: 5, clicks: 0 }], 'clicks').winner, 0);
  assert.equal(R.pickWinner([{ variant: 0, sent: 10, opens: 4, clicks: 0 }, { variant: 1, sent: 10, opens: 4, clicks: 0 }]).winner, 0, 'a tie goes to the first subject');
  assert.match(R.pickWinner([{ variant: 0, sent: 0, opens: 0 }, { variant: 1, sent: 0, opens: 0 }]).note, /No test email/);
});

test('batch settings need a gap when a batch size is set', () => {
  assert.deepEqual(R.batchSettings({ batch_size: '50', batch_gap_min: '30' }), { size: 50, gap: 30 });
  assert.deepEqual(R.batchSettings({}), { size: 0, gap: 0 });
  assert.throws(() => R.batchSettings({ batch_size: '50', batch_gap_min: '0' }), /minutes between/);
  assert.throws(() => R.batchSettings({ batch_size: '-1' }), /Batch size/);
});

// ------------------------------------------------------------------ bounces
test('SMTP failures: only a refused recipient is a bounce; connection and login failures never are', () => {
  assert.deepEqual(R.classifySmtpFailure('SMTP 550 after recipient'), { bounce: true, kind: 'hard', code: '550', status: '' });
  assert.equal(R.classifySmtpFailure('SMTP 550 after RCPT').kind, 'hard');
  assert.equal(R.classifySmtpFailure('SMTP 451 after recipient').kind, 'soft');
  assert.equal(R.classifySmtpFailure('SMTP 552 after recipient').kind, 'soft', 'mailbox full');
  assert.equal(R.classifySmtpFailure('SMTP 535 after password authentication').bounce, false);
  assert.equal(R.classifySmtpFailure('SMTP timeout').bounce, false);
  assert.equal(R.classifySmtpFailure('').bounce, false);
});
test('bounce notices in the mailbox are read for the address, the kind and our message id', () => {
  const hard = R.parseDsn({ from: 'MAILER-DAEMON@mx.example.net', subject: 'Undelivered Mail Returned to Sender', text: 'Final-Recipient: rfc822; gone@example.org\nAction: failed\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550 5.1.1 User unknown\n\nMessage-ID: <rh.4412.0a1b2c3d4e5f@crr.example>' });
  assert.deepEqual([hard.recipient, hard.status, hard.kind, hard.messageId], ['gone@example.org', '5.1.1', 'hard', 4412]);
  assert.match(hard.reason, /User unknown|550/); assert.equal(hard.providerMessageId, 'rh.4412.0a1b2c3d4e5f@crr.example');
  const soft = R.parseDsn({ from: 'postmaster@x.test', subject: 'Delivery Status Notification (Delay)', text: 'Final-Recipient: rfc822; full@example.org\nStatus: 4.2.2\nmailbox is full' });
  assert.equal(soft.kind, 'soft');
  const full5 = R.parseDsn({ from: 'mailer-daemon@x.test', subject: 'Mail delivery failed', text: 'Final-Recipient: rfc822; q@example.org\nStatus: 5.2.2' });
  assert.equal(full5.kind, 'soft', '5.2.2 is a full mailbox, not a dead address');
  const fallback = R.parseDsn({ from: 'mailer-daemon@x.test', subject: 'failure notice', text: 'Sorry, we could not deliver to <nobody@example.org>. 550 no such user.' });
  assert.equal(fallback.recipient, 'nobody@example.org');
  assert.equal(R.parseDsn({ from: 'jane@example.org', subject: 'Re: your estimate', text: 'Thanks, sounds good.' }), null, 'an ordinary reply is not a bounce');
  assert.equal(R.parseDsn({ from: 'mailer-daemon@x.test', subject: 'failure notice', text: 'no addresses here' }), null);
});
test('bounce health warns at 3%, suspends at 5% and waits for enough volume; strikes lengthen the pause', () => {
  assert.equal(R.bounceHealth({ attempts: 10, hard: 5 }).level, 'low_volume', 'a handful of sends is not a rate');
  assert.equal(R.bounceHealth({ attempts: 100, hard: 2 }).level, 'ok');
  assert.equal(R.bounceHealth({ attempts: 100, hard: 3 }).level, 'warn');
  assert.equal(R.bounceHealth({ attempts: 100, hard: 5 }).level, 'suspend');
  assert.equal(R.bounceHealth({ attempts: 40, hard: 4 }).level, 'warn', '10% of 40 is warned, not suspended, below the suspend minimum');
  assert.deepEqual([1, 2, 3, 9].map((n) => R.penaltyHours(n)), [24, 72, 168, 168]);
});
test('warmup ramps the daily limit and ends', () => {
  assert.deepEqual(R.warmupLimit('standard', '2026-10-01', '2026-10-01'), { day: 0, limit: 50, done: false });
  assert.equal(R.warmupLimit('standard', '2026-10-01', '2026-10-04').limit, 400);
  assert.equal(R.warmupLimit('standard', '2026-10-01', '2026-10-11').done, true);
  assert.equal(R.warmupLimit('standard', '2026-10-01', '2026-10-11').limit, null);
  assert.equal(R.warmupLimit('gentle', '2026-10-01', '2026-10-01').limit, 20);
  assert.equal(R.warmupLimit('standard', '2026-10-05', '2026-10-01').limit, 50, 'before the start day: the first stage');
});

// ------------------------------------------------------------------ address checks
test('address checks: syntax, dead domains, typos, throwaway and role addresses', async () => {
  const mx = async (d) => { if (d === 'nomail.example') { const e = new Error('x'); e.code = 'ENOTFOUND'; throw e; } if (d === 'flaky.example') { const e = new Error('x'); e.code = 'ESERVFAIL'; throw e; } return [{ exchange: `mx.${d}`, priority: 10 }]; };
  const v = (a) => R.validateAddress(a, { resolveMx: mx });
  assert.equal((await v('pat@example.com')).result, 'valid');
  assert.equal((await v('pat@@example.com')).result, 'invalid');
  assert.equal((await v('a b@example.com')).result, 'invalid');
  assert.equal((await v('.pat@example.com')).result, 'invalid');
  assert.equal((await v('pat@example')).result, 'invalid');
  assert.equal((await v('pat@nomail.example')).result, 'invalid');
  assert.equal((await v('pat@flaky.example')).result, 'unknown');
  const typo = await v('pat@gmial.com'); assert.equal(typo.result, 'risky'); assert.equal(typo.suggestion, 'pat@gmail.com');
  assert.equal((await v('x@mailinator.com')).result, 'risky');
  assert.equal((await v('info@example.com')).result, 'risky');
  assert.equal((await R.validateAddress('pat@example.com')).result, 'valid', 'syntax-only when no resolver is given');
  assert.equal(R.validateSyntax('x'.repeat(65) + '@example.com').ok, false);
});

// ------------------------------------------------------------------ sending-domain DNS
test('sending domain: records to add, and a check that compares what DNS returns', () => {
  const recs = R.domainRecords({ domain: 'mail.crr.example', trackingHost: 'track.crr.example', dkimSelector: 'k1', dkimValue: 'v=DKIM1; k=rsa; p=ABC123', spfInclude: 'spf.provider.example', appHost: 'ops.example.com' });
  assert.deepEqual(recs.map((r) => r.key), ['spf', 'dkim', 'dmarc', 'tracking', 'mx']);
  assert.equal(recs[0].value, 'v=spf1 include:spf.provider.example ~all');
  assert.equal(recs[1].name, 'k1._domainkey.mail.crr.example');
  assert.equal(recs[3].type, 'CNAME');
  const d = { spfInclude: 'spf.provider.example', dkimKind: 'txt', dkimValue: 'v=DKIM1; k=rsa; p=ABC123', trackingHost: 'track.crr.example', appHost: 'ops.example.com' };
  const good = R.evaluateDomainDns(d, { spf: [['v=spf1 include:spf.provider.example ~all']], dkim: [['v=DKIM1; k=rsa; ', 'p=ABC123']], dmarc: [['v=DMARC1; p=none']], tracking: ['ops.example.com.'], mx: [{ exchange: 'mx.example' }] });
  assert.equal(good.status, 'verified'); assert.equal(good.mx.ok, true);
  const noInclude = R.evaluateDomainDns(d, { spf: [['v=spf1 include:other.example ~all']], dkim: [['v=DKIM1; p=ABC123']], dmarc: [['v=DMARC1; p=none']], tracking: ['ops.example.com'] });
  assert.equal(noInclude.status, 'failed'); assert.match(noInclude.spf.detail, /does not include spf.provider.example/);
  const wrongKey = R.evaluateDomainDns(d, { spf: [['v=spf1 include:spf.provider.example ~all']], dkim: [['v=DKIM1; p=DIFFERENT']], dmarc: [['v=DMARC1; p=none']], tracking: ['ops.example.com'] });
  assert.equal(wrongKey.dkim.ok, false); assert.match(wrongKey.dkim.detail, /not the value you saved/);
  const badTrack = R.evaluateDomainDns(d, { spf: [['v=spf1 include:spf.provider.example ~all']], dkim: [['v=DKIM1; p=ABC123']], dmarc: [['v=DMARC1; p=none']], tracking: ['elsewhere.example'] });
  assert.equal(badTrack.tracking.ok, false); assert.match(badTrack.tracking.detail, /not ops.example.com/);
  const none = R.evaluateDomainDns({ dkimKind: 'txt' }, {});
  assert.equal(none.status, 'failed'); assert.equal(none.spf.ok, false); assert.equal(none.tracking, null);
  const cname = R.evaluateDomainDns({ dkimKind: 'cname', dkimValue: 'sel.dkim.provider.example' }, { spf: [['v=spf1 ~all']], dkimCname: ['sel.dkim.provider.example.'], dmarc: [['v=DMARC1; p=none']] });
  assert.equal(cname.dkim.ok, true); assert.equal(cname.status, 'verified');
  assert.equal(R.cleanHost('HTTPS://Mail.Example.com/path'), 'mail.example.com');
  assert.throws(() => R.cleanHost('not a host'), /host name/);
});
test('deliverability advice names what is wrong and what to do', () => {
  const a = R.reputationAdvice({ health: R.bounceHealth({ attempts: 100, hard: 6 }), auth: { spf: true, dkim: false, dmarc: true }, suspended: true });
  assert.ok(a.some((x) => x.level === 'bad' && /paused/.test(x.text)));
  assert.ok(a.some((x) => /DKIM is not set up/.test(x.text)));
  assert.ok(R.reputationAdvice({ health: R.bounceHealth({ attempts: 100, hard: 0 }), auth: { spf: true, dkim: true, dmarc: true } }).some((x) => x.level === 'ok'));
});

// ------------------------------------------------------------------ countdown image
// A small GIF decoder: the other half of the round trip, so the test fails if the encoder writes something no viewer can read.
function decodeGif(buf) {
  let p = 6; const w = buf.readUInt16LE(p); const h = buf.readUInt16LE(p + 2); const flags = buf[p + 4]; p += 7;
  const gct = []; if (flags & 0x80) { const n = 1 << ((flags & 7) + 1); for (let i = 0; i < n; i++) { gct.push([buf[p], buf[p + 1], buf[p + 2]]); p += 3; } }
  const frames = []; let canvas = new Uint8Array(w * h); let delay = 0;
  while (buf[p] !== 0x3b) {
    if (buf[p] === 0x21) {
      if (buf[p + 1] === 0xf9) delay = buf.readUInt16LE(p + 4);
      p += 2; while (buf[p]) p += buf[p] + 1; p++;
    } else if (buf[p] === 0x2c) {
      const x0 = buf.readUInt16LE(p + 1); const y0 = buf.readUInt16LE(p + 3); const iw = buf.readUInt16LE(p + 5); const ih = buf.readUInt16LE(p + 7); p += 10;
      const min = buf[p++]; const data = [];
      while (buf[p]) { for (let i = 0; i < buf[p]; i++) data.push(buf[p + 1 + i]); p += buf[p] + 1; } p++;
      const idx = lzwDecode(Buffer.from(data), min, iw * ih);
      for (let y = 0; y < ih; y++) for (let x = 0; x < iw; x++) canvas[(y0 + y) * w + x0 + x] = idx[y * iw + x];
      frames.push({ px: Uint8Array.from(canvas), delay });
    } else throw new Error(`bad block ${buf[p]} at ${p}`);
  }
  return { w, h, gct, frames };
}
function lzwDecode(data, min, want) {
  const clear = 1 << min; const eoi = clear + 1; let size = min + 1; let next = eoi + 1;
  let table = []; const reset = () => { table = []; for (let i = 0; i < clear; i++) table[i] = [i]; size = min + 1; next = eoi + 1; };
  reset(); const out = []; let bits = 0; let cur = 0; let pos = 0; let prev = null;
  while (out.length < want) {
    while (bits < size && pos < data.length) { cur |= data[pos++] << bits; bits += 8; }
    if (bits < size) break;
    const code = cur & ((1 << size) - 1); cur >>>= size; bits -= size;
    if (code === clear) { reset(); prev = null; continue; }
    if (code === eoi) break;
    let entry;
    if (code < next && table[code]) entry = table[code];
    else if (prev) entry = [...prev, prev[0]];
    else throw new Error('bad code');
    out.push(...entry);
    if (prev && next < 4096) { table[next++] = [...prev, entry[0]]; if (next === (1 << size) && size < 12) size++; }
    prev = entry;
  }
  return out;
}

test('the countdown GIF decodes to exactly the frames that were drawn, one per second, and is small', () => {
  const ms = (2 * 86400 + 3 * 3600 + 4 * 60 + 5) * 1000;
  const gif = renderCountdown(ms, { width: 480 });
  assert.equal(gif.subarray(0, 6).toString(), 'GIF89a');
  const d = decodeGif(gif);
  const { w, h } = sizeFor(480);
  assert.deepEqual([d.w, d.h], [w, h]);
  assert.equal(d.frames.length, 60);
  assert.equal(d.frames[0].delay, 100);
  for (const i of [0, 1, 7, 59]) {
    const want = drawFrame(ms - i * 1000, { width: 480 });
    assert.deepEqual(Buffer.from(d.frames[i].px), Buffer.from(want.px), `frame ${i} matches what was drawn`);
  }
  assert.notDeepEqual(Buffer.from(d.frames[0].px), Buffer.from(d.frames[1].px), 'the seconds actually change');
  assert.ok(gif.length < 40000, `60 frames fit in ${gif.length} bytes`);
  // palette is the chosen colours
  const colored = decodeGif(renderCountdown(ms, { width: 300, bg: '#ff0000', text: '#00ff00', label: '#0000ff' }));
  assert.deepEqual(colored.gct.slice(0, 3), [[255, 0, 0], [0, 255, 0], [0, 0, 255]]);
});
test('a timer that has ended shows the ended text; a short one has fewer frames; days can be hidden', () => {
  const ended = decodeGif(renderCountdown(0, { width: 400, expiredText: 'Sale is over' }));
  assert.equal(ended.frames.length, 1);
  assert.deepEqual(Buffer.from(ended.frames[0].px), Buffer.from(drawFrame(0, { width: 400, expiredText: 'Sale is over' }).px));
  assert.ok(ended.frames[0].px.some((v) => v === 1), 'the text is drawn');
  const short = decodeGif(renderCountdown(3500, { width: 400 }));
  assert.equal(short.frames.length, 4);
  const nodays = drawFrame(90061000, { width: 480, showDays: false });
  const withdays = drawFrame(90061000, { width: 480, showDays: true });
  assert.notDeepEqual(Buffer.from(nodays.px), Buffer.from(withdays.px));
  assert.deepEqual(parts(90061000), { total: 90061, d: 1, h: 1, m: 1, s: 1 });
  assert.deepEqual(parts(-5), { total: 0, d: 0, h: 0, m: 0, s: 0 });
  assert.equal(drawable('Ends: 5pm!'), 'ENDS: 5PM!'); assert.equal(drawable('é'), ' ');
});

// ------------------------------------------------------------------ timer kinds
const str = (v, { max = 160, min = 0, label = 'Value' } = {}) => { const s = String(v ?? '').trim(); if (s.length < min) { const e = new Error(`${label} is required`); e.crm = true; throw e; } return s.slice(0, max); };
test('timers: fixed, from first view and repeating all work out the time left', () => {
  const now = new Date(Date.UTC(2026, 9, 19, 15, 0, 0)); // Mon 11:00 New York
  assert.equal(remainingFor({ kind: 'fixed', ends_at: new Date(Date.UTC(2026, 9, 19, 16, 0)) }, now), 3600000);
  assert.ok(remainingFor({ kind: 'fixed', ends_at: new Date(Date.UTC(2026, 9, 19, 14, 0)) }, now) < 0);
  assert.equal(remainingFor({ kind: 'duration', duration_min: 60 }, now, null), 3600000, 'no first view yet: the full time');
  assert.equal(remainingFor({ kind: 'duration', duration_min: 60 }, now, new Date(now.getTime() - 30 * 60000)), 1800000);
  assert.ok(remainingFor({ kind: 'duration', duration_min: 60 }, now, new Date(now.getTime() - 90 * 60000)) < 0);
  assert.equal(remainingFor({ kind: 'recurring', recur_unit: 'day', recur_time: '17:00', tz: 'America/New_York' }, now), 6 * 3600000, 'today 17:00 New York is 21:00 UTC');
  assert.equal(remainingFor({ kind: 'recurring', recur_unit: 'day', recur_time: '09:00', tz: 'America/New_York' }, now), 22 * 3600000, 'already past 09:00, so tomorrow');
  // Friday 17:00 New York from Monday 11:00 New York = 4 days + 6 hours
  assert.equal(remainingFor({ kind: 'recurring', recur_unit: 'week', recur_dow: 5, recur_time: '17:00', tz: 'America/New_York' }, now), (4 * 24 + 6) * 3600000);
  assert.equal(remainingFor({ kind: 'recurring', recur_unit: 'week', recur_dow: 1, recur_time: '10:00', tz: 'America/New_York' }, now), (7 * 24 - 1) * 3600000, 'Monday 10:00 has passed: next Monday');
});
test('timer form input is checked and a wall time is read in the timer zone', () => {
  const t = normalizeTimer({ name: 'Sale', kind: 'fixed', ends_at: '2026-12-01T17:00', tz: 'America/New_York', width: '999', bg_color: '#112233' }, { str });
  assert.equal(t.ends_at.toISOString(), '2026-12-01T22:00:00.000Z', '17:00 New York in December is 22:00 UTC');
  assert.equal(t.width, 600); assert.equal(t.bg_color, '#112233'); assert.equal(t.text_color, '#ffffff');
  const far = normalizeTimer({ name: 'Sale', kind: 'fixed', ends_at: '2026-12-01T09:00', tz: 'Pacific/Auckland' }, { str });
  assert.equal(far.ends_at.toISOString(), '2026-11-30T20:00:00.000Z', '09:00 in Auckland (UTC+13) is the evening before in UTC');
  assert.throws(() => normalizeTimer({ name: 'x', kind: 'fixed', ends_at: '2026-02-31T10:00' }, { str }), /does not exist/);
  assert.throws(() => normalizeTimer({ name: 'x', kind: 'fixed', ends_at: '' }, { str }), /end date/);
  assert.throws(() => normalizeTimer({ name: 'x', kind: 'duration', duration_min: '0' }, { str }), /1 minute/);
  assert.throws(() => normalizeTimer({ name: 'x', kind: 'recurring', recur_time: '25:00' }, { str }), /HH:MM/);
  assert.throws(() => normalizeTimer({ name: 'x', kind: 'recurring', recur_unit: 'week', recur_time: '10:00', recur_dow: '9' }, { str }), /weekday/);
  assert.throws(() => normalizeTimer({ name: 'x', kind: 'duration', duration_min: '60', bg_color: 'red' }, { str }), /colour/);
  assert.throws(() => normalizeTimer({ name: 'x', kind: 'weird' }, { str }), /Choose/);
  const snip = embedSnippets('https://ops.example.com/', { token: 'a'.repeat(32), width: 480 });
  assert.match(snip.image, /^<img src="https:\/\/centraltree\.pro\/cd\/a{32}\.gif"/);
  assert.match(snip.script, /cd\/a{32}\.js/);
});
