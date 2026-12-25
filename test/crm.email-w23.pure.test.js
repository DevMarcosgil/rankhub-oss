// test/crm.email-w23.pure.test.js — W2.3 (GHL parity: provider webhooks, blocked domains, sender priority and verification, per-type domains, topics, statistics
// helpers, header and loop checks, blocklist lookups, throttle guidance, system email wording, builder blocks, brand kit from a page, Postmaster mapping).
// No database, no network, no server: plain functions only. All names, addresses and files are fixtures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as R from '../src/crm/email-rules-w23.js';
import { parseBlocks, renderEmail, renderText, blockTexts, safeUrl } from '../src/crm/email-builder.js';
import { parseEmail } from '../src/integrations/imap.js';

const KEY = 'key-' + '0123456789abcdef0123456789abcdef';
const sig = (ts, token = 'tok123', key = KEY) => ({ timestamp: String(ts), token, signature: R.mailgunSignature(key, ts, token) });
const NOW = 1_800_000_000_000;

// ---------------- provider webhooks (D-A1-115) ----------------
test('Mailgun signature: HMAC of timestamp and token, five minute replay window, nothing else passes', () => {
  const ts = Math.floor(NOW / 1000);
  assert.deepEqual(R.verifyMailgun(KEY, sig(ts), { nowMs: NOW }), { ok: true });
  assert.equal(R.verifyMailgun(KEY, sig(ts, 'tok123', 'another-key-another-key-123456'), { nowMs: NOW }).ok, false, 'a signature made with a different key');
  assert.equal(R.verifyMailgun(KEY, { ...sig(ts), token: 'other' }, { nowMs: NOW }).ok, false, 'the token is part of what is signed');
  assert.equal(R.verifyMailgun(KEY, sig(ts - 301), { nowMs: NOW }).reason, 'timestamp outside the replay window', 'a captured request replayed later');
  assert.equal(R.verifyMailgun(KEY, sig(ts + 301), { nowMs: NOW }).ok, false, 'a timestamp from the future');
  assert.equal(R.verifyMailgun(KEY, sig(ts - 299), { nowMs: NOW }).ok, true);
  for (const bad of [null, undefined, {}, { timestamp: 'x', token: 'a', signature: 'b' }, { timestamp: String(ts), token: '', signature: 'a'.repeat(64) }, { timestamp: String(ts), token: 'a', signature: 'zz' }]) assert.equal(R.verifyMailgun(KEY, bad, { nowMs: NOW }).ok, false);
  assert.equal(R.verifyMailgun('', sig(ts), { nowMs: NOW }).ok, false, 'no key saved means nothing verifies');
});
test('Mailgun events: delivered, opened, clicked, hard and soft failures, complaints and unsubscribes map; everything else is ignored', () => {
  const ev = (event, extra = {}) => ({ 'event-data': { id: 'ev-1', event, recipient: 'Amy@Example.com', message: { headers: { 'message-id': 'rh.5.abc@example.com' } }, ...extra } });
  assert.equal(R.mailgunEvent(ev('delivered')).kind, 'delivered');
  assert.equal(R.mailgunEvent(ev('opened')).kind, 'opened');
  const click = R.mailgunEvent(ev('clicked', { url: 'https://example.com/a' }));
  assert.deepEqual([click.kind, click.url, click.address, click.messageKey], ['clicked', 'https://example.com/a', 'amy@example.com', 'rh.5.abc@example.com']);
  assert.equal(R.mailgunEvent(ev('failed', { severity: 'permanent', 'delivery-status': { code: 550, description: 'No such user' } })).kind, 'hard_bounce');
  const soft = R.mailgunEvent(ev('failed', { severity: 'temporary', 'delivery-status': { code: 452 } }));
  assert.deepEqual([soft.kind, soft.code], ['soft_bounce', 452]);
  assert.equal(R.mailgunEvent(ev('complained')).kind, 'complaint');
  assert.equal(R.mailgunEvent(ev('unsubscribed')).kind, 'unsubscribed');
  for (const other of ['accepted', 'stored', 'rejected', 'enriched']) assert.equal(R.mailgunEvent(ev(other)), null);
  assert.equal(R.mailgunEvent({ 'event-data': { event: 'opened' } }), null, 'an event with no id cannot be de-duplicated, so it is dropped');
  assert.equal(R.mailgunEvent(null), null); assert.equal(R.mailgunEvent({}), null);
  assert.equal(R.mailgunEvent(ev('opened', { message: { headers: { 'message-id': '<RH.5.ABC@Example.com>' } } })).messageKey, 'rh.5.abc@example.com', 'angle brackets and case are normalised');
});

// ---------------- blocked domains (D-A1-118) ----------------
test('blocked domains: cleaned to a bare domain, covers subdomains, never a lookalike', () => {
  assert.equal(R.cleanDomain(' Spam-Example.COM '), 'spam-example.com');
  assert.equal(R.cleanDomain('someone@Bad.example.org'), 'bad.example.org');
  assert.equal(R.cleanDomain('https://bad.example.org/path'), 'bad.example.org');
  for (const bad of ['', 'localhost', 'not a domain', 'a..b.com', '-x.com', 'x.c', '127.0.0.1']) assert.throws(() => R.cleanDomain(bad), (e) => e.statusCode === 400);
  const blocked = ['example.com'];
  assert.equal(R.blockedBy('amy@example.com', blocked), 'example.com');
  assert.equal(R.blockedBy('amy@MAIL.Example.com', blocked), 'example.com');
  assert.equal(R.blockedBy('amy@notexample.com', blocked), null);
  assert.equal(R.blockedBy('amy@example.com.evil.net', blocked), null);
  assert.equal(R.blockedBy('nonsense', blocked), null);
  assert.match(R.blockedMessage('example.com'), /blocked/);
});

// ---------------- sender priority and verification (D-A1-122, D-A1-119) ----------------
test('sender priority: campaign, then the person, then the workspace, then the provider, then the server; the name falls through on its own', () => {
  const all = { campaign: { name: 'Spring Team', email: 'spring@roof.example' }, user: { name: 'Riley', email: 'riley@roof.example' }, workspace: { name: 'Roof Co', email: 'office@roof.example' }, provider: { email: 'p@roof.example' }, server: { email: 's@roof.example' } };
  assert.deepEqual(R.pickSender(all), { email: 'spring@roof.example', name: 'Spring Team', source: 'campaign' });
  assert.equal(R.pickSender({ ...all, campaign: null }).email, 'riley@roof.example');
  assert.equal(R.pickSender({ ...all, campaign: null, user: { name: '', email: '' } }).source, 'workspace');
  assert.equal(R.pickSender({ workspace: { name: '', email: '' }, provider: { email: 'p@roof.example' }, server: { email: 's@roof.example' } }).source, 'provider');
  assert.equal(R.pickSender({ server: { email: 's@roof.example' } }).source, 'server');
  assert.equal(R.pickSender({ campaign: { name: '', email: 'c@roof.example' }, workspace: { name: 'Roof Co', email: 'o@roof.example' } }).name, 'Roof Co', 'a campaign with no name keeps the workspace name');
  assert.equal(R.pickSender({}).email, '');
  assert.equal(R.SENDER_PRECEDENCE.map((x) => x[0]).join(','), 'campaign,user,workspace,provider,server', 'the order shown to people is the order used');
});
test('sender verification: with it required only a confirmed address is used; none confirmed is a block with a reason', () => {
  const cands = { campaign: { email: 'new@roof.example' }, workspace: { name: 'Roof Co', email: 'office@roof.example' } };
  assert.equal(R.pickSender(cands, { verified: new Set(['office@roof.example']) }).email, 'office@roof.example', 'falls to the next confirmed address');
  const none = R.pickSender(cands, { verified: new Set() });
  assert.equal(none.email, ''); assert.match(none.blocked, /not verified/);
  assert.equal(R.pickSender(cands, { verified: null }).email, 'new@roof.example', 'not required: the first address wins');
  const a = R.newVerifyToken(); const b = R.newVerifyToken();
  assert.notEqual(a.token, b.token); assert.equal(a.hash, R.hashToken(a.token)); assert.match(a.token, /^[A-Za-z0-9_-]{30,}$/); assert.notEqual(a.hash, a.token, 'only the hash is stored');
});

// ---------------- per-type sending domains (D-A2-110) ----------------
test('per-type domains: the kind of email picks the domain, the person part stays', () => {
  assert.equal(R.typeOfMessage({ campaign: 4 }), 'marketing'); assert.equal(R.typeOfMessage({ sequence: 2 }), 'marketing');
  assert.equal(R.typeOfMessage({}), 'transactional'); assert.equal(R.typeOfMessage({ calendar: true }), 'calendar');
  assert.equal(R.withTypeDomain('office@roof.example', 'news.roof.example'), 'office@news.roof.example');
  assert.equal(R.withTypeDomain('office@roof.example', ''), 'office@roof.example');
  assert.equal(R.withTypeDomain('nonsense', 'news.roof.example'), 'nonsense');
  assert.deepEqual(Object.keys(R.EMAIL_TYPES), ['marketing', 'transactional', 'calendar']);
});

// ---------------- topics ----------------
test('topics: a name of two characters or more, trimmed', () => {
  assert.deepEqual(R.cleanTopic({ name: '  Seasonal offers ', description: 'Twice a year' }), { name: 'Seasonal offers', description: 'Twice a year' });
  assert.throws(() => R.cleanTopic({ name: 'a' }), (e) => e.statusCode === 400);
});

// ---------------- statistics helpers ----------------
test('drill-down: every metric has a fixed condition, anything else is refused (no text from a request reaches SQL)', () => {
  for (const k of Object.keys(R.DRILL_METRICS)) assert.equal(typeof R.drillWhere(k), 'string', k);
  for (const bad of ["opened' OR 1=1 --", '', 'all', undefined, '1;DROP TABLE x']) assert.equal(R.drillWhere(bad), null);
  assert.match(R.drillWhere('delivered'), /bounce_type/);
});
test('per-link table: unique people and total clicks, most clicked first, links with no click still listed; trend has no holes', () => {
  const t = R.linkTable([{ link_index: 1, unique_clicks: 3, total_clicks: 7 }, { link_index: 0, unique_clicks: 1, total_clicks: 1 }], ['https://example.com/a', 'https://example.com/b', 'https://example.com/c'], 10);
  assert.deepEqual(t.map((x) => [x.index, x.unique, x.total, x.rate]), [[1, 3, 7, 30], [0, 1, 1, 10], [2, 0, 0, 0]]);
  assert.equal(t[0].url, 'https://example.com/b');
  assert.equal(R.linkTable([], [], 0).length, 0);
  const tr = R.fillTrend([{ day: '2026-11-01', sent: 5, opened: 2, clicked: 1 }, { day: '2026-11-04', sent: 3, opened: 0, clicked: 0 }]);
  assert.deepEqual(tr.map((d) => [d.day, d.sent]), [['2026-11-01', 5], ['2026-11-02', 0], ['2026-11-03', 0], ['2026-11-04', 3]]);
  assert.deepEqual(R.fillTrend([]), []);
  assert.equal(R.tagOk(' Roof-Offer '), 'roof-offer'); assert.equal(R.tagOk(''), null); assert.equal(R.tagOk('x'.repeat(51)), null);
});

// ---------------- header compliance and loops (D-A1-117) ----------------
test('header check: a well-formed marketing message passes; newlines, repeats, long lines, bad ids and a missing unsubscribe header are named', () => {
  const good = [['From', '"Roof Co" <office@roof.example>'], ['To', 'amy@example.com'], ['Subject', 'Hello'], ['Date', 'Sat, 07 Nov 2026 10:00:00 GMT'], ['Message-ID', '<rh.1.ab@roof.example>'], ['List-Unsubscribe', '<https://app.example/u/1.x>'], ['MIME-Version', '1.0']];
  assert.deepEqual(R.checkHeaders(good, { marketing: true }), { ok: true, issues: [] });
  const ids = (h, o) => R.checkHeaders(h, o).issues.map((i) => i.id);
  assert.ok(ids(good.map(([k, v]) => (k === 'Subject' ? [k, 'a\nBcc: x@evil.example'] : [k, v]))).includes('newline'));
  assert.ok(ids([...good, ['From', 'b@roof.example']]).includes('dup_from'));
  assert.ok(ids(good.map(([k, v]) => (k === 'Subject' ? [k, 'x'.repeat(1000)] : [k, v]))).includes('too_long'));
  assert.ok(ids(good.map(([k, v]) => (k === 'Message-ID' ? [k, 'no-brackets'] : [k, v]))).includes('bad_message_id'));
  assert.ok(ids(good.filter(([k]) => k !== 'List-Unsubscribe'), { marketing: true }).includes('no_list_unsubscribe'));
  assert.ok(!ids(good.filter(([k]) => k !== 'List-Unsubscribe'), { marketing: false }).includes('no_list_unsubscribe'), 'a one-to-one message needs none');
  assert.ok(ids(good.map(([k, v]) => (k === 'From' ? [k, 'not an address'] : [k, v]))).includes('bad_from'));
  assert.ok(ids(good.map(([k, v]) => (k === 'Date' ? [k, 'whenever'] : [k, v]))).includes('bad_date'));
  assert.equal(R.checkHeaders(good.map(([k, v]) => (k === 'From' ? [k, ''] : [k, v]))).ok, false);
  assert.ok(ids([...good, ['Bad Name', 'x']]).includes('bad_name'));
});
test('mail loops: too many hops, one of our own messages coming back, an X-Loop marker, an empty return path that is not a delivery notice', () => {
  assert.equal(R.detectLoop({ received: 30 }).loop, true);
  assert.equal(R.detectLoop({ received: 10 }).loop, false);
  assert.equal(R.detectLoop({ messageId: 'rh.5.abc@roof.example' }).loop, true);
  assert.equal(R.detectLoop({ messageId: 'abc@roof.example' }).loop, false);
  assert.equal(R.detectLoop({ xloop: 'rankhub' }).loop, true);
  assert.equal(R.detectLoop({ returnPath: '<>', subject: 'Hello there' }).loop, true);
  assert.equal(R.detectLoop({ returnPath: '<>', subject: 'Undelivered Mail Returned to Sender' }).loop, false, 'a real bounce notice is not a loop');
  assert.equal(R.detectLoop({}).loop, false);
  const own = ['From: a@example.com', 'To: b@example.com', 'Subject: Hi', 'Message-ID: <rh.5.abc@example.com>', '', 'body'].join('\r\n');
  assert.equal(parseEmail(own).loop.loop, true, 'the mailbox reader flags it');
  assert.equal(parseEmail(own.replace('rh.5.abc', 'plain')).loop.loop, false);
});

// ---------------- blocklist lookups (D-A1-117) ----------------
test('blocklist lookups: only DNS names are asked, a listing is read from 127.0.0.x, a refused lookup is not a verdict, a timeout is an error not a pass', async () => {
  assert.equal(R.reverseIp('192.0.2.7'), '7.2.0.192');
  assert.deepEqual([R.readAnswer(['127.0.0.2']), R.readAnswer([]), R.readAnswer(['127.255.255.254']), R.readAnswer(['10.0.0.1'])], ['listed', 'clean', 'unusable', 'clean']);
  const asked = [];
  const resolve4 = async (name) => {
    asked.push(name);
    if (name.endsWith('zen.spamhaus.org')) return ['127.0.0.2'];
    if (name.endsWith('barracudacentral.org')) { const e = new Error('nx'); e.code = 'ENOTFOUND'; throw e; }
    if (name.endsWith('bl.spamcop.net')) return await new Promise(() => {}); // never answers
    const e = new Error('nx'); e.code = 'ENODATA'; throw e;
  };
  const r = await R.runBlocklists({ ips: ['192.0.2.7', 'not-an-ip', '10.0.0.1'], domains: ['roof.example'], resolve4, timeoutMs: 30 });
  assert.ok(asked.includes('7.2.0.192.zen.spamhaus.org') && asked.includes('roof.example.dbl.spamhaus.org'));
  assert.ok(asked.every((n) => /\.(zen\.spamhaus\.org|b\.barracudacentral\.org|bl\.spamcop\.net|dbl\.spamhaus\.org|multi\.surbl\.org)$/.test(n)), 'every question is under a known list zone');
  assert.ok(!asked.some((n) => n.includes('not-an-ip')), 'a bad address is skipped');
  assert.ok(!asked.some((n) => n.startsWith('1.0.0.10.')), 'a private address is never looked up');
  const by = Object.fromEntries(r.results.filter((x) => x.target === '192.0.2.7').map((x) => [x.list, x.state]));
  assert.deepEqual(by, { 'Spamhaus ZEN': 'listed', Barracuda: 'clean', SpamCop: 'error' });
  assert.equal(r.listed, 1); assert.ok(r.errors >= 1);
});

// ---------------- reputation and throttling (D-A5-065) ----------------
test('throttle status: says what is wrong and what to do; a quiet account gets a plain all-clear', () => {
  assert.equal(R.isThrottleReason('SMTP 451 4.7.1 rate limited, try again later'), true);
  assert.equal(R.isThrottleReason('Mailgun 421: too many connections'), true);
  assert.equal(R.isThrottleReason('550 5.1.1 user unknown'), false);
  const ok = R.throttleStatus({});
  assert.equal(ok.level, 'ok'); assert.match(ok.headline, /Nothing is limiting/);
  const bad = R.throttleStatus({ paused: true, listed: 2, throttled: 6, capped: 12, cap: 200, auth: { spf: false } });
  assert.equal(bad.level, 'act');
  const text = bad.steps.join(' ');
  for (const w of [/paused/, /blocklist/, /slowed or deferred/, /daily limit of 200/, /SPF/]) assert.match(text, w);
  assert.equal(R.throttleStatus({ capped: 3 }).level, 'watch');
  assert.equal(R.throttleStatus({ throttled: 2 }).level, 'watch');
  assert.equal(R.throttleStatus({ postmaster: { spamRate: 0.4, reputation: 'low' } }).level, 'act');
  assert.equal(R.throttleStatus({ postmaster: { spamRate: 0.15 } }).level, 'watch');
});

// ---------------- system email wording (D-A1-123) ----------------
test('system emails: the standard wording is exactly what was sent before, with the security sentence last', () => {
  const link = 'https://app.example/reset-password?token=abc';
  assert.deepEqual(R.renderSystemEmail('password_reset', null, { link, expires: '30 minutes' }),
    { subject: 'Reset your RankHub password', text: `Reset your password: ${link}\n\nThis link expires in 30 minutes and can be used once. If you did not request it, ignore this email.` });
  assert.equal(R.renderSystemEmail('email_verify', null, { link, expires: '24 hours' }).text, `Confirm your email address: ${link}\n\nThis link expires in 24 hours and can be used once. If you did not request it, ignore this email.`);
  assert.equal(R.renderSystemEmail('invitation', null, { link }).text, `Join your team's RankHub workspace: ${link}\n\nThis invitation expires in seven days. If you did not expect it, ignore this email.`);
  assert.equal(R.renderSystemEmail('email_change_code', null, { code: '123456' }).text, 'Your code is 123456. It works for 15 minutes. If you did not ask for this, ignore this message.');
});
test('system emails: staff change the wording but cannot remove the link, the code or the security sentence, add web addresses or HTML, or use other fields', () => {
  const ok = R.cleanSystemTemplate('password_reset', { subject: 'Roof Co: reset your password', body: 'Hi there. Use this to choose a new password: {{link}}\n\nIt stops working in {{expires}}.' });
  const out = R.renderSystemEmail('password_reset', ok, { link: 'https://app.example/x', expires: '30 minutes' });
  assert.match(out.text, /choose a new password: https:\/\/app\.example\/x/);
  assert.ok(out.text.endsWith('If you did not request it, ignore this email.'), 'the security sentence is last');
  // the sentence written by staff is not repeated, and one left out is added
  const withLine = R.renderSystemEmail('password_reset', { subject: 's', body: 'Open {{link}}. If you did not request it, ignore this email.' }, { link: 'L' });
  assert.equal(withLine.text.match(/ignore this email/g).length, 1);
  const without = R.renderSystemEmail('invitation', { subject: 's', body: 'Come and join: {{link}}' }, { link: 'L' });
  assert.ok(without.text.endsWith('If you did not expect it, ignore this email.'));
  const refuse = (key, t, re) => assert.throws(() => R.cleanSystemTemplate(key, t), (e) => e.statusCode === 400 && re.test(e.message), JSON.stringify(t));
  refuse('password_reset', { subject: 's', body: 'No link in this message at all, sorry.' }, /must keep \{\{link\}\}/);
  refuse('email_change_code', { subject: 's', body: 'Your code is on its way, please wait.' }, /must keep \{\{code\}\}/);
  refuse('password_reset', { subject: 's', body: 'Go to {{link}} or visit https://evil.example/login now' }, /web addresses/);
  refuse('password_reset', { subject: 's', body: 'Go to {{link}} or visit www.evil.example now' }, /web addresses/);
  refuse('password_reset', { subject: 'Visit evil.com', body: 'Go to {{link}} please now.' }, /subject/);
  refuse('password_reset', { subject: 's', body: 'Go to {{link}} <a href="x">now</a> please' }, /plain text/);
  refuse('password_reset', { subject: 's', body: 'Go to {{link}} and tell {{contact.name}} please' }, /not available/);
  refuse('password_reset', { subject: '', body: 'Go to {{link}} please now' }, /subject/);
  assert.throws(() => R.cleanSystemTemplate('nope', { subject: 's', body: 'Go to {{link}} please now' }), (e) => e.statusCode === 404 && /cannot be edited/.test(e.message));
  assert.equal(R.renderSystemEmail('password_reset', { subject: 'a\r\nBcc: x@evil.example', body: 'Go {{link}}' }, { link: 'L' }).subject.includes('\n'), false, 'a subject cannot carry a header');
  assert.ok(R.FIXED_EMAILS.some((f) => /unsubscribe link/.test(f.fixed)), 'the fixed list names the unsubscribe link');
});

// ---------------- builder blocks (GHL-291) ----------------
test('builder: columns, social icons, menu, video and product blocks validate, render through link tracking, and have a plain-text form', async () => {
  const blocks = parseBlocks([
    { type: 'columns', cols: [{ title: 'Repairs', text: 'Leaks fixed.' }, { title: 'Inspections', text: 'Free look.', button_label: 'Book', button_url: 'https://example.com/book' }] },
    { type: 'social', items: 'facebook | https://example.com/fb\ninstagram | https://example.com/ig' },
    { type: 'menu', items: 'Home | https://example.com\nServices | https://example.com/services' },
    { type: 'video', url: 'https://youtu.be/abcdefghijk' },
    { type: 'product', title: 'Roof check', price: 'From the price list', url: 'https://example.com/check', description: 'A visit and a written report.' },
  ]);
  assert.deepEqual(blocks.map((b) => b.type), ['columns', 'social', 'menu', 'video', 'product']);
  assert.equal(blocks[3].src, 'https://img.youtube.com/vi/abcdefghijk/hqdefault.jpg');
  const seen = [];
  const { html, links } = await renderEmail(blocks, { link: (u, n) => { seen.push(u); return `https://t.example/k/${n}`; } });
  assert.equal(links.length, 7, 'every link is tracked: 1 column button, 2 social, 2 menu, 1 for the video (picture and words share it), 1 for the product');
  assert.ok(html.includes('https://t.example/k/0') && !html.includes('https://example.com/book'), 'the visitor goes through the tracked address');
  assert.match(html, /Facebook/); assert.match(html, /Watch the video/); assert.match(html, /Roof check/);
  const text = renderText(blocks);
  for (const w of [/Repairs/, /Book: https:\/\/example\.com\/book/, /Facebook: https:\/\/example\.com\/fb/, /Services: https:\/\/example\.com\/services/, /Roof check/]) assert.match(text, w);
  assert.ok(blockTexts(blocks).includes('Roof check'), 'merge fields in the new blocks are checked');
  const bad = (b, re) => assert.throws(() => parseBlocks([b]), (e) => e.statusCode === 400 && re.test(e.message), JSON.stringify(b).slice(0, 80));
  bad({ type: 'columns', cols: [{ title: 'One', text: 'x' }] }, /2 or 3 columns/);
  bad({ type: 'columns', cols: [{ title: 'A', text: 'x' }, { title: 'B', text: 'y', button_label: 'Go', button_url: 'javascript:alert(1)' }] }, /button needs/);
  bad({ type: 'social', items: 'facebook | javascript:alert(1)' }, /https/);
  bad({ type: 'social', items: 'myspace | https://example.com' }, /network must be/);
  bad({ type: 'social', items: Array.from({ length: 9 }, () => 'facebook | https://example.com').join('\n') }, /up to 8/);
  bad({ type: 'menu', items: 'Home https://example.com' }, /label \| address/);
  bad({ type: 'video', url: 'https://vimeo.com/123' }, /picture address/);
  bad({ type: 'video', url: 'javascript:alert(1)' }, /https/);
  bad({ type: 'product', title: 'X', url: 'data:text/html,<script>' }, /needs a link/);
  assert.equal(parseBlocks([{ type: 'video', url: 'https://vimeo.com/123', src: 'https://example.com/thumb.jpg' }])[0].src, 'https://example.com/thumb.jpg');
  assert.equal(safeUrl('javascript:alert(1)'), '', 'the shared URL check still refuses script addresses');
});
test('builder: the HTML block is sanitised the way the HTML import is (no scripts, handlers or script links)', () => {
  const b = parseBlocks([{ type: 'html', html: '<p onclick="x()">Hi</p><script>alert(1)</script><a href="javascript:alert(1)">bad</a><iframe src="https://evil.example"></iframe>' }])[0];
  assert.ok(!/script|onclick|javascript:|iframe/i.test(b.html), b.html);
});

// ---------------- brand kit from a page (GHL-320) ----------------
test('brand kit from a page: most used colours first, a logo, a second picture, fonts it names; nothing else is trusted', () => {
  const html = `<html><head><title>Roof Co | Repairs</title><meta name="theme-color" content="#1f6feb"><meta property="og:image" content="/img/share.png">
    <link rel="icon" href="/favicon.ico"><link href="https://fonts.googleapis.com/css2?family=Lora:wght@400&family=Roboto+Slab&display=swap" rel="stylesheet">
    <style>body{font-family:'Open Sans',Arial;color:#222222} a{color:#b42318} .b{background:#b42318} .c{border-color:#b42318} h1{font-family:Lora,serif}</style></head>
    <body><img src="/img/logo.svg" alt="Roof Co logo"><img src="/img/photo.jpg"><p style="color:#abc">x</p><script>var c="#123456"</script></body></html>`;
  const kit = R.kitFromHtml(html, 'https://roof.example/about');
  assert.equal(kit.title, 'Roof Co | Repairs');
  assert.equal(kit.logo_url, 'https://roof.example/img/logo.svg');
  assert.equal(kit.logo2_url, 'https://roof.example/img/share.png');
  assert.equal(kit.colors[0], '#1f6feb', 'the page\'s theme colour leads');
  assert.ok(kit.colors.includes('#b42318') && kit.colors.includes('#aabbcc') && !kit.colors.includes('#123456'), 'colours come from styles, not from script text');
  assert.ok(kit.colors.length <= 10);
  assert.deepEqual(kit.fonts.slice(0, 3), ['Lora', 'Roboto Slab', 'Open Sans']);
  assert.ok(kit.fonts.length <= 5 && !kit.fonts.includes('Arial'));
  const none = R.kitFromHtml('<html><body>plain</body></html>', 'https://roof.example/');
  assert.deepEqual([none.logo_url, none.colors.length, none.fonts.length], ['', 0, 0]);
});

// ---------------- Google Postmaster Tools (D-A2-045) ----------------
test('Postmaster: the newest day maps to percentages and a reputation word; an empty answer is all nulls; the two hosts are fixed', () => {
  const m = R.mapPostmaster({ trafficStats: [{ name: 'domains/roof.example/trafficStats/20261105', userReportedSpamRatio: 0.0012, domainReputation: 'HIGH', spfSuccessRatio: 0.99, dkimSuccessRatio: 1, dmarcSuccessRatio: 0.98, inboundEncryptionRatio: 0.9 }] });
  assert.deepEqual(m, { date: '2026-11-05', spamRate: 0.12, reputation: 'high', spfRate: 99, dkimRate: 100, dmarcRate: 98, tlsRate: 90 });
  assert.deepEqual(R.mapPostmaster({}), { date: '', spamRate: null, reputation: '', spfRate: null, dkimRate: null, dmarcRate: null, tlsRate: null });
  assert.equal(R.POSTMASTER_HOST, 'gmailpostmastertools.googleapis.com'); assert.equal(R.POSTMASTER_TOKEN_URL, 'https://oauth2.googleapis.com/token');
});
