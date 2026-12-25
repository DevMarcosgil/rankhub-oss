// test/crm.jn107.pure.test.js — no database, no network. JobNimbus parity batch 5 (communication): the outbound-email
// gate, quiet hours in America/New_York (DST included), the daily cap, SPF/DMARC evaluation and @mention parsing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const rules = await import('../src/crm/comm-rules.js');

test('gate OFF blocks with the Settings reason, whatever SMTP says; ON needs SMTP too', () => {
  assert.deepEqual(rules.emailGate({ outbound_email: 0 }, true), { on: false, adapter: 'smtp', reason: 'Outbound email is off (Settings)' });
  assert.equal(rules.emailGate({}, false).reason, 'Outbound email is off (Settings)');
  assert.equal(rules.emailGate(undefined, true).on, false, 'no settings row = off');
  assert.equal(rules.emailGate({ outbound_email: 1 }, false).on, false);
  assert.match(rules.emailGate({ outbound_email: 1 }, false).reason, /SMTP is not configured/);
  assert.deepEqual(rules.emailGate({ outbound_email: '1' }, true), { on: true, adapter: 'smtp', reason: '' });
});

test('quiet hours 21:00-08:00 America/New_York, summer and winter', () => {
  const s = { quiet_start: '21:00', quiet_end: '08:00', tz: 'America/New_York' };
  // 21:30 EDT on Oct 4 -> 08:00 EDT Oct 5 = 12:00Z
  assert.equal(rules.quietUntil(new Date('2026-10-05T01:30:00Z'), s).toISOString(), '2026-10-05T12:00:00.000Z');
  // 03:00 EDT -> 08:00 EDT the same day
  assert.equal(rules.quietUntil(new Date('2026-10-05T07:00:00Z'), s).toISOString(), '2026-10-05T12:00:00.000Z');
  // 22:00 EST in December -> 08:00 EST = 13:00Z
  assert.equal(rules.quietUntil(new Date('2026-12-02T03:00:00Z'), s).toISOString(), '2026-12-02T13:00:00.000Z');
  // Edges: 20:59 is open, 21:00 is quiet, 08:00 is open again.
  assert.equal(rules.quietUntil(new Date('2026-10-05T00:59:00Z'), s), null);
  assert.notEqual(rules.quietUntil(new Date('2026-10-05T01:00:00Z'), s), null);
  assert.equal(rules.quietUntil(new Date('2026-10-05T12:00:00Z'), s), null);
  assert.equal(rules.quietUntil(new Date('2026-10-05T15:00:00Z'), s), null, '11:00 EDT is open');
});

test('quiet hours across the DST change land on 08:00 local, not 07:00 or 09:00', () => {
  const s = { quiet_start: '21:00', quiet_end: '08:00', tz: 'America/New_York' };
  // Fall back: 21:00 EDT Oct 31 -> 08:00 EST Nov 1 = 13:00Z (12 hours of wall time, 13 real hours).
  assert.equal(rules.quietUntil(new Date('2026-11-01T01:00:00Z'), s).toISOString(), '2026-11-01T13:00:00.000Z');
  // Spring forward: 22:00 EST Mar 7 2026 -> 08:00 EDT Mar 8 = 12:00Z.
  assert.equal(rules.quietUntil(new Date('2026-03-08T03:00:00Z'), s).toISOString(), '2026-03-08T12:00:00.000Z');
});

test('quiet hours follow the contact zone; a bad zone falls back to New York; equal start/end = never quiet', () => {
  const at = new Date('2026-10-05T03:30:00Z'); // 23:30 EDT, 20:30 PDT
  assert.equal(rules.quietUntil(at, { tz: 'America/Los_Angeles' }), null);
  assert.equal(rules.quietUntil(at, { tz: 'Not/AZone' }).toISOString(), '2026-10-05T12:00:00.000Z');
  assert.equal(rules.quietUntil(at, { quiet_start: '09:00', quiet_end: '09:00' }), null);
  // A daytime (non-wrapping) window.
  assert.equal(rules.quietUntil(new Date('2026-10-05T16:30:00Z'), { quiet_start: '12:00', quiet_end: '13:00', tz: 'America/New_York' }).toISOString(), '2026-10-05T17:00:00.000Z');
  assert.equal(rules.minutesOf('24:00'), null); assert.equal(rules.minutesOf('7:00'), null); assert.equal(rules.minutesOf('07:05'), 425);
});

test('daily cap: default 200, remaining never negative, overflow waits for the next local morning', () => {
  assert.deepEqual(rules.capCheck(0, 200), { limit: 200, remaining: 200, allowed: true });
  assert.deepEqual(rules.capCheck(199, 200), { limit: 200, remaining: 1, allowed: true });
  assert.deepEqual(rules.capCheck(200, 200), { limit: 200, remaining: 0, allowed: false });
  assert.deepEqual(rules.capCheck(250, 200), { limit: 200, remaining: 0, allowed: false });
  assert.equal(rules.capCheck(5, 0).limit, 200, 'a zero cap is not "unlimited", it is the default');
  assert.equal(rules.capCheck(5, 'x').limit, 200);
  assert.equal(rules.nextMorning(new Date('2026-10-05T15:00:00Z'), { quiet_end: '08:00', quiet_tz: 'America/New_York' }).toISOString(), '2026-10-06T12:00:00.000Z');
  assert.equal(rules.localDayStart(new Date('2026-10-05T15:00:00Z'), 'America/New_York').toISOString(), '2026-10-05T04:00:00.000Z');
  assert.equal(rules.localDayStart(new Date('2026-10-05T02:00:00Z'), 'America/New_York').toISOString(), '2026-10-04T04:00:00.000Z', '22:00 EDT still counts toward Oct 4');
});

test('SPF/DMARC: present records pass, absent are missing, chunked TXT joins', () => {
  const r = rules.evaluateDns('example.com', { root: [['v=spf1 include:_spf.example.net ', '~all'], ['google-site-verification=x']], dmarc: [['v=DMARC1; p=quarantine; rua=mailto:d@example.com']] });
  assert.equal(r.spf, 'pass'); assert.equal(r.spf_record, 'v=spf1 include:_spf.example.net ~all');
  assert.equal(r.dmarc, 'pass'); assert.equal(r.dmarc_policy, 'quarantine');
  const none = rules.evaluateDns('example.org', { root: [['some other txt']], dmarc: [] });
  assert.equal(none.spf, 'missing'); assert.equal(none.dmarc, 'missing'); assert.equal(none.dmarc_policy, '');
  assert.equal(rules.evaluateDns('x.com', { root: [['v=spf10 nope']] }).spf, 'missing', 'v=spf10 is not SPF');
  assert.equal(rules.domainOf('Office <x>'), '');
  assert.equal(rules.domainOf('crew@Mail.Example.com'), 'mail.example.com');
});

test('mention parser: names, dotted names, quoted names and emails; not plain email addresses', () => {
  assert.deepEqual(rules.parseMentions('hey @jane.doe@x.com and @Bob, also @"Mary Ann" @sam_lee. write to a@b.com @jo.'), ['mary ann', 'jane.doe@x.com', 'bob', 'sam_lee', 'jo']);
  assert.deepEqual(rules.parseMentions('no mentions here, mail me at crew@example.com'), []);
  assert.deepEqual(rules.parseMentions('(@Bob) and @bob again'), ['bob']);
  assert.deepEqual(rules.parseMentions(''), []);
});

test('mention matcher: email, full name, local part, unique first name; ambiguity matches nobody', () => {
  const users = [
    { id: 1, name: 'Jane Doe', email: 'jane@example.com' },
    { id: 2, name: 'Bob Smith', email: 'bob@example.com' },
    { id: 3, name: 'Bob Jones', email: 'bjones@example.com' },
    { id: 4, name: 'Mary Ann Lee', email: 'mal@example.com' },
  ];
  assert.deepEqual(rules.matchMentions(['jane'], users), [1], 'unique first name');
  assert.deepEqual(rules.matchMentions(['bob'], users), [2], 'local part bob@ wins before first-name ambiguity');
  assert.deepEqual(rules.matchMentions(['bob.jones'], users), [3]);
  assert.deepEqual(rules.matchMentions(['bjones@example.com'], users), [3]);
  assert.deepEqual(rules.matchMentions(['mary ann lee'], users), [4]);
  assert.deepEqual(rules.matchMentions(['mary'], users), [4]);
  assert.deepEqual(rules.matchMentions(['nobody', 'smith'], users), []);
  const twins = [{ id: 7, name: 'Sam A', email: 'a@x.com' }, { id: 8, name: 'Sam B', email: 'b@x.com' }];
  assert.deepEqual(rules.matchMentions(['sam'], twins), [], 'two Sams: nobody is guessed');
});

// ---------- email-in: IMAP over a fake socket ----------
import { EventEmitter } from 'node:events';
const imap = await import('../src/integrations/imap.js');
const { tokenFrom, inboundPlan } = await import('../src/crm/email-in.js');

// Scripted IMAP server. Replies are emitted in small chunks so literals arrive split across 'data' events.
function fakeImap({ messages, user = 'log@example.com', pass = 'p"w\\d' }) {
  const sock = new EventEmitter();
  sock.log = []; sock.seen = new Set();
  const emit = (text) => {
    const buf = Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf8');
    setImmediate(() => { for (let i = 0; i < buf.length; i += 7) sock.emit('data', buf.subarray(i, i + 7)); });
  };
  sock.write = (line) => {
    sock.log.push(line.trim());
    const [tag, cmd, ...rest] = line.trim().split(' ');
    const arg = rest.join(' ');
    if (cmd === 'LOGIN') return emit(arg === `${imap.quote(user)} ${imap.quote(pass)}` ? `${tag} OK LOGIN done\r\n` : `${tag} NO [AUTHENTICATIONFAILED] bad\r\n`);
    if (cmd === 'SELECT') return emit(`* ${messages.length} EXISTS\r\n* OK [UIDVALIDITY 1]\r\n${tag} OK [READ-WRITE] SELECT done\r\n`);
    if (cmd === 'SEARCH') return emit(`* SEARCH ${messages.filter((m) => !m.seen).map((m) => m.seq).join(' ')}\r\n${tag} OK SEARCH done\r\n`);
    if (cmd === 'FETCH') {
      const seq = Number(rest[0]); const m = messages.find((x) => x.seq === seq);
      const raw = Buffer.from(m.raw, 'utf8');
      return emit(Buffer.concat([Buffer.from(`* ${seq} FETCH (BODY[] {${raw.length}}\r\n`), raw, Buffer.from(`)\r\n${tag} OK FETCH done\r\n`)]));
    }
    if (cmd === 'STORE') { sock.seen.add(Number(rest[0])); return emit(`* ${rest[0]} FETCH (FLAGS (\\Seen))\r\n${tag} OK STORE done\r\n`); }
    if (cmd === 'LOGOUT') return emit(`* BYE\r\n${tag} OK LOGOUT done\r\n`);
    return emit(`${tag} BAD unknown\r\n`);
  };
  sock.end = () => {}; sock.destroy = () => {};
  emit('* OK [CAPABILITY IMAP4rev1] fake ready\r\n');
  return sock;
}
const RAW1 = [
  'From: "Jamie Lee" <Jamie@Example.com>',
  'To: log+0123456789abcdef@example.com',
  'Subject: =?UTF-8?B?Um9vZiBsZWFrIOKAkyBhdHRpYw==?=',
  'Message-ID: <abc.1@mail.example.com>',
  'In-Reply-To: <rh.5.aa11@roof.example>',
  'MIME-Version: 1.0',
  'Content-Type: multipart/alternative; boundary="b1"',
  '',
  '--b1',
  'Content-Type: text/plain; charset=utf-8',
  'Content-Transfer-Encoding: quoted-printable',
  '',
  'Water in the attic =E2=80=94 again.',
  'Can you come Tuesday?=',
  ' Thanks',
  '',
  'On Mon, Oct 5, 2026 at 9:00 AM Crew <crew@roof.example> wrote:',
  '> old text',
  '--b1',
  'Content-Type: text/html; charset=utf-8',
  '',
  '<p>Water in the attic</p>',
  '--b1--',
  '',
].join('\r\n');

test('IMAP client: LOGIN (quoted), SELECT, SEARCH UNSEEN, FETCH literal split across chunks, STORE \\Seen only when handled', async () => {
  const sock = fakeImap({ messages: [{ seq: 1, raw: RAW1 }, { seq: 2, raw: 'From: a@b.co\r\nSubject: skip me\r\n\r\nbody\r\n' }, { seq: 3, raw: 'x', seen: true }] });
  const got = [];
  const out = await imap.fetchUnseen({ user: 'log@example.com', pass: 'p"w\\d', connect: async () => sock, onMessage: async (raw, seq) => { got.push({ seq, raw: raw.toString('utf8') }); return seq === 1; } });
  assert.deepEqual(out, { found: 2, fetched: 2, handled: 1 });
  assert.equal(got[0].raw, RAW1, 'literal bytes are exact');
  assert.deepEqual([...sock.seen], [1], 'unhandled message stays unseen');
  assert.deepEqual(sock.log.map((l) => l.split(' ').slice(1, 3).join(' ')), ['LOGIN "log@example.com"', 'SELECT INBOX', 'SEARCH UNSEEN', 'FETCH 1', 'STORE 1', 'FETCH 2', 'LOGOUT']);
  assert.equal(sock.log[0], 'A1 LOGIN "log@example.com" "p\\"w\\\\d"', 'quotes and backslashes escaped');
});

test('IMAP client: a refused LOGIN throws and nothing is fetched; line breaks in credentials are refused', async () => {
  const sock = fakeImap({ messages: [{ seq: 1, raw: RAW1 }] });
  let called = 0;
  await assert.rejects(imap.fetchUnseen({ user: 'log@example.com', pass: 'wrong', connect: async () => sock, onMessage: async () => { called++; return true; } }), /LOGIN failed: NO \[AUTHENTICATIONFAILED\]/);
  assert.equal(called, 0);
  assert.throws(() => imap.quote('a\r\nA2 DELETE INBOX'), /line breaks/);
});

test('message parser: encoded subject, From name, ids, quoted-printable text with the quoted history removed', () => {
  const m = imap.parseEmail(Buffer.from(RAW1, 'utf8'));
  assert.equal(m.from, 'jamie@example.com'); assert.equal(m.fromName, 'Jamie Lee');
  assert.deepEqual(m.to, ['log+0123456789abcdef@example.com']);
  assert.equal(m.subject, 'Roof leak – attic');
  assert.equal(m.messageId, 'abc.1@mail.example.com'); assert.deepEqual(m.inReplyTo, ['rh.5.aa11@roof.example']);
  assert.match(m.text, /^Water in the attic — again\.\nCan you come Tuesday\? Thanks/);
  assert.equal(imap.stripQuoted(m.text), 'Water in the attic — again.\nCan you come Tuesday? Thanks');
  const html = imap.parseEmail('From: x@y.co\r\nContent-Type: text/html\r\nAuto-Submitted: auto-replied\r\n\r\n<div>Hi<br>there &amp; you</div>');
  assert.equal(html.text, 'Hi\nthere & you'); assert.equal(html.autoSubmitted, true);
  const b64 = imap.parseEmail('From: x@y.co\r\nSubject: Caf\xc3\xa9\r\nContent-Transfer-Encoding: base64\r\n\r\nSGVsbG8gd29ybGQ=\r\n');
  assert.equal(b64.text, 'Hello world'); assert.equal(b64.subject, 'Café', 'raw 8-bit UTF-8 header decodes');
});

test('email-in routing: workspace token from a plus address; From user = BCC log to recipients; From contact = inbound', () => {
  assert.equal(tokenFrom(['someone@x.com', 'Log+0123456789ABCDEF@example.com']), '0123456789abcdef');
  assert.equal(tokenFrom(['log+short@example.com', 'log@example.com']), null);
  const users = [{ id: 9, email: 'crew@roof.example' }];
  const contacts = [{ id: 1, project_id: 10, email: 'jamie@example.com' }, { id: 2, project_id: 11, email: 'jamie@example.com' }, { id: 3, project_id: 10, email: 'adj@ins.example' }];
  assert.deepEqual(inboundPlan({ from: 'jamie@example.com', to: [], cc: [] }, { users, contacts }), { kind: 'inbound', userId: null, targets: [{ contact_id: 1, project_id: 10 }, { contact_id: 2, project_id: 11 }] });
  assert.deepEqual(inboundPlan({ from: 'crew@roof.example', to: ['adj@ins.example'], cc: ['nobody@x.com'] }, { users, contacts }), { kind: 'logged', userId: 9, targets: [{ contact_id: 3, project_id: 10 }] });
  assert.deepEqual(inboundPlan({ from: 'stranger@x.com', to: [], cc: [] }, { users, contacts }).targets, []);
});
