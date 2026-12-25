// test/crm.calendar-w31.pure.test.js: W3.1 (GHL parity: calendars and booking). No database, no network, no server: plain functions only.
// All names, addresses and sites are fixtures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import * as R from '../src/crm/calendar-w31-rules.js';
import { manageLinkPath } from '../src/crm/calendar.js';
import { NOTICE_JOB } from '../src/crm/calendar.js';
import { NOTICE_JOB as NOTIFY_JOB } from '../src/crm/calendar-notify.js';
import { sourceLabel } from '../src/crm/inbox-rules-w21.js';

const throwsMsg = (fn, re) => assert.throws(fn, (e) => e.crm === true && e.statusCode === 400 && re.test(e.message));

// ---------------- readable booking address (D-A2-090) ----------------
test('slug: lower-case words and dashes, 3 to 60 characters, reserved words and doubled dashes refused, empty means none', () => {
  assert.equal(R.cleanSlug('  Roof-Check  '), 'roof-check');
  assert.equal(R.cleanSlug(''), null);
  assert.equal(R.cleanSlug(undefined), null);
  for (const bad of ['ab', '-roof', 'roof-', 'roof check', 'roof_check', 'ro--of', 'roof/../x', 'roof.html', '<script>', 'a'.repeat(61), 'embed', 'manage', 'api']) throwsMsg(() => R.cleanSlug(bad), /booking address/);
  assert.ok(R.SLUG_RE.test('a1b') && R.SLUG_RE.test('free-inspection-2026'));
  assert.match(R.newPublicKey(), R.KEY_RE);
  assert.notEqual(R.newPublicKey(), R.newPublicKey());
});

// ---------------- the description: escaped first (GHL-064) ----------------
test('rich description: bold, italic, https links, bullets and paragraphs; a pasted tag, handler or javascript link stays plain text', () => {
  assert.equal(R.richText('Hello **world** and _you_.'), '<p>Hello <strong>world</strong> and <em>you</em>.</p>');
  assert.equal(R.richText('One\n\nTwo\nthree'), '<p>One</p><p>Two<br>three</p>');
  assert.equal(R.richText('- a\n- b'), '<ul><li>a</li><li>b</li></ul>');
  assert.match(R.richText('[site](https://www.example.com/a?x=1&y=2)'), /^<p><a href="https:\/\/www\.example\.com\/a\?x=1&amp;y=2" target="_blank" rel="noopener noreferrer nofollow">site<\/a><\/p>$/);
  const hostile = [
    '<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '[x](javascript:alert(1))', '[x](data:text/html;base64,AAAA)', '[x](https://a.example.com" onmouseover="alert(1))',
    '**<b onclick=1>x</b>**', '"><svg onload=alert(1)>', "'-alert(1)-'",
  ];
  for (const h of hostile) {
    const out = R.richText(h);
    assert.ok(!/<script|<img|<svg|<b |<\/b>/i.test(out), `no raw tag from ${h}: ${out}`);
    assert.ok(!/href="javascript:|href="data:/i.test(out), `no script link from ${h}`);
    const tags = [...out.matchAll(/<\/?([a-z0-9]+)/gi)].map((m) => m[1].toLowerCase());
    assert.ok(tags.every((t) => ['p', 'br', 'a', 'strong', 'em', 'ul', 'li'].includes(t)), `only the allowed tags remain for ${h}: ${out}`);
  }
  assert.equal(R.richText(''), '');
  assert.equal(R.richText(null), '');
  assert.ok(R.richText('x'.repeat(5000)).length < 2100, 'long text is cut');
});

// ---------------- look of the page ----------------
test('colour is #rrggbb or empty; the style variable is built from a validated colour only; button text is one short line', () => {
  assert.equal(R.cleanColor(' #1A73E8 '), '#1a73e8');
  assert.equal(R.cleanColor(''), '');
  for (const bad of ['red', '#fff', '#12345', '#12345g', 'url(x)', '#123456;background:url(x)', 'expression(1)']) throwsMsg(() => R.cleanColor(bad), /colour/);
  assert.equal(R.colorStyle('#1a73e8'), '--bk-accent:#1a73e8');
  assert.equal(R.colorStyle('red;x:y'), '');
  assert.equal(R.colorStyle(''), '');
  assert.equal(R.cleanButtonText('  Book   now \n'), 'Book   now');
  throwsMsg(() => R.cleanButtonText('x'.repeat(41)), /40/);
});

// ---------------- look busy (D-A2-023) ----------------
test('look busy hides a steady share of times: the same ones every load, never all of them, nothing for 0 or one time', () => {
  const items = Array.from({ length: 40 }, (_, i) => ({ start_at: new Date(Date.UTC(2027, 0, 5, 14, i * 15)).toISOString(), label: `t${i}` }));
  assert.equal(R.lookBusy(items, 0, 'c1'), items);
  const half = R.lookBusy(items, 50, 'c1');
  assert.ok(half.length > 8 && half.length < 32, `about half stay: ${half.length}`);
  assert.deepEqual(R.lookBusy(items, 50, 'c1'), half, 'a refresh shows the same times');
  assert.notDeepEqual(R.lookBusy(items, 50, 'c2').map((s) => s.label), half.map((s) => s.label), 'another calendar hides other times');
  for (const pct of [10, 90, 150, 'abc']) assert.ok(R.lookBusy(items, pct, 'c1').length >= 1);
  assert.equal(R.lookBusy(items.slice(0, 1), 90, 'c1').length, 1);
  assert.deepEqual(R.lookBusy(items, 90, 'c1').every((s) => items.includes(s)), true, 'only real times are returned');
  assert.equal(R.cleanLookBusy(''), 0);
  assert.equal(R.cleanLookBusy('45'), 45);
  for (const bad of [-1, 91, 2.5, 'x']) throwsMsg(() => R.cleanLookBusy(bad), /0 to 90/);
});

// ---------------- booking window counting open days (D-A2-024) ----------------
test('booking window: calendar days by default; with count-open-days only days that have opening hours use it up', () => {
  const weekdays = [1, 2, 3, 4, 5].map((day) => ({ day, start: 540, end: 1020 }));
  const now = Date.parse('2027-01-04T15:00:00Z'); // Monday 2027-01-04, 10:00 in New York
  const tz = 'America/New_York';
  assert.equal(R.lastBookableDate({ availability: weekdays, tz, nowMs: now, days: 7, countOpenDays: false }), '2027-01-11');
  // 5 open days after Monday: Tue 5, Wed 6, Thu 7, Fri 8, then Mon 11 (the weekend does not count).
  assert.equal(R.lastBookableDate({ availability: weekdays, tz, nowMs: now, days: 5, countOpenDays: true }), '2027-01-11');
  assert.equal(R.lastBookableDate({ availability: weekdays, tz, nowMs: now, days: 6, countOpenDays: true }), '2027-01-12');
  assert.equal(R.lastBookableDate({ availability: weekdays, tz, nowMs: now, days: 5, countOpenDays: false }), '2027-01-09', 'the same 5 days without the toggle end on the Saturday');
  assert.equal(R.lastBookableDate({ availability: [], tz, nowMs: now, days: 5, countOpenDays: true }), '2027-01-04', 'no hours at all: nothing past today');
  assert.equal(R.lastBookableDate({ availability: weekdays, tz, nowMs: now, days: 0, countOpenDays: true }), null);
  const oneDay = [{ day: 3, start: 540, end: 1020 }];
  assert.equal(R.lastBookableDate({ availability: oneDay, tz, nowMs: now, days: 3, countOpenDays: true }), '2027-01-20', 'three Wednesdays ahead');
  // The zone decides what "today" is: 02:00 UTC on the 5th is still the 4th in New York.
  assert.equal(R.lastBookableDate({ availability: weekdays, tz, nowMs: Date.parse('2027-01-05T02:00:00Z'), days: 1, countOpenDays: false }), '2027-01-05');
  assert.equal(R.lastBookableDate({ availability: weekdays, tz: 'Pacific/Auckland', nowMs: Date.parse('2027-01-05T02:00:00Z'), days: 1, countOpenDays: false }), '2027-01-06', 'Auckland is already on the 5th');
});

// ---------------- several lengths (D-A2-084) ----------------
test('meeting lengths: whole 5-minute steps, up to 8, sorted; the calendar length joins the choices; one listed length is no picker', () => {
  assert.deepEqual(R.parseDurations('60, 30,30 ; 90'), [30, 60, 90]);
  assert.deepEqual(R.parseDurations(''), []);
  assert.deepEqual(R.parseDurations([45, 15]), [15, 45]);
  for (const bad of ['4', '7', '481', '30.5', 'abc', '1,2,3,4,5,6,7,8,9'.split(',').map((n) => n * 5).join(',')]) throwsMsg(() => R.parseDurations(bad), /lengths|Offer up/);
  assert.deepEqual(R.allowedDurations({ durations: '30,60', duration_minutes: 45 }), [30, 45, 60]);
  assert.deepEqual(R.allowedDurations({ durations: '', duration_minutes: 45 }), []);
  assert.deepEqual(R.allowedDurations({ durations: 'bad', duration_minutes: 45 }), []);
  assert.equal(R.durationsText([30, 60]), '30, 60');
});

// ---------------- places to meet (D-A2-085) ----------------
test('places to meet: phone, in person, Zoom or an https link; one per line; the video link is never shown before booking', () => {
  const list = R.parseLocations('phone: We call the number you give\nin_person: 12 Main St, Richmond\nzoom\ncustom: https://meet.example.com/room-1');
  assert.deepEqual(list.map((l) => [l.id, l.type]), [['l1', 'phone'], ['l2', 'in_person'], ['l3', 'zoom'], ['l4', 'custom']]);
  assert.equal(list[2].value, '');
  assert.equal(list[3].value, 'https://meet.example.com/room-1');
  assert.equal(R.locationsText(list), 'phone: We call the number you give\nin_person: 12 Main St, Richmond\nzoom\ncustom: https://meet.example.com/room-1');
  assert.deepEqual(R.parseLocations(''), []);
  assert.equal(R.parseLocations([{ type: 'phone', value: '' }])[0].label, 'Phone call');
  for (const bad of ['in_person', 'custom: http://meet.example.com', 'custom: javascript:alert(1)', 'custom: not a url', 'fax: 1', `in_person: ${'x'.repeat(201)}`, Array.from({ length: 7 }, () => 'zoom').join('\n')]) throwsMsg(() => R.parseLocations(bad), /.+/);
  assert.deepEqual(R.parseLocationsJson('[{"id":"l1"}]'), [{ id: 'l1' }]);
  assert.deepEqual(R.parseLocationsJson('{broken'), []);
  assert.deepEqual(R.parseLocationsJson(null), []);
});

// ---------------- embed: frame policy and snippets (D-A2-033) ----------------
test('embed origins: https sites only, no path, no wildcard, no scheme tricks; a page nobody listed can only be framed by itself', () => {
  assert.deepEqual(R.parseOrigins('https://www.Example.com/\nhttps://shop.example.org:8443, https://www.example.com'), ['https://www.example.com', 'https://shop.example.org:8443']);
  assert.deepEqual(R.parseOrigins(''), []);
  for (const bad of ['*', 'https://*.example.com', 'http://www.example.com', 'https://example', 'https://www.example.com/page', 'javascript:alert(1)', 'https://www.example.com;script-src *', "https://a.example.com'", 'https://127.0.0.1', 'data:text/html,x', 'https://a.example.com https://b']) throwsMsg(() => R.parseOrigins(bad), /website|https address/);
  assert.equal(R.frameAncestors([], true), "frame-ancestors 'self'");
  assert.equal(R.frameAncestors(['https://www.example.com'], false), "frame-ancestors 'self'", 'without ?embed=1 only the page itself may frame it');
  assert.equal(R.frameAncestors(['https://www.example.com', 'https://b.example.org'], true), "frame-ancestors 'self' https://www.example.com https://b.example.org");
  assert.ok(!R.BOOKING_CSP(['https://www.example.com'], true).includes('*'), 'never a wildcard');
  assert.match(R.BOOKING_CSP([], false), /default-src 'none'.*script-src 'self'.*form-action 'self'.*base-uri 'none'.*frame-ancestors 'self'$/);
  assert.ok(!/unsafe-eval|script-src[^;]*unsafe-inline/.test(R.BOOKING_CSP(['https://www.example.com'], true)), 'no inline script');
});
test('embed snippets: fixed shape, sandboxed iframe, the token is checked, nothing from a calendar name is printed', () => {
  const token = 'a'.repeat(32);
  const s = R.embedSnippets('https://app.example.com', { token, key: 'b'.repeat(16), slugs: ['roof-check', 'gutter-fix', 'bad slug!'] });
  assert.equal(s.iframe, `<iframe src="https://app.example.com/b/${token}?embed=1" title="Book an appointment" width="100%" height="780" style="border:0;max-width:720px" sandbox="allow-forms allow-scripts allow-same-origin allow-popups" loading="lazy"></iframe>`);
  assert.equal(s.script, `<script src="https://app.example.com/b/${token}/embed.js" async></script>`);
  assert.match(s.multi, /src="https:\/\/app\.example\.com\/book\/b{16}\?c=roof-check,gutter-fix&amp;embed=1"|src="https:\/\/app\.example\.com\/book\/b{16}\?c=roof-check,gutter-fix&embed=1"/);
  assert.ok(!R.embedSnippets('https://app.example.com', { token, key: 'b'.repeat(16), slugs: ['only-one'] }).multi, 'one calendar needs no list page');
  assert.ok(!/allow-top-navigation/.test(s.iframe), 'the frame may not navigate the parent');
  throwsMsg(() => R.embedSnippets('https://app.example.com', { token: 'nope' }), /calendar/);
  const evil = R.embedSnippets('https://app.example.com"><script>x</script>', { token });
  assert.ok(!evil.iframe.includes('<script>'), 'the origin is attribute-escaped');
});
test('embed loader: builds the iframe for its own token only and listens for a height number from that frame only', () => {
  assert.throws(() => R.loaderJs('x'), /calendar/);
  const token = 'c'.repeat(32);
  const js = R.loaderJs(token);
  assert.ok(js.includes(`"/b/${token}?embed=1"`) && js.includes('sandbox'));
  const made = []; const listeners = {};
  const script = { src: 'https://app.example.com/b/x/embed.js', parentNode: { insertBefore: (n) => made.push(n) }, nextSibling: null };
  const doc = { currentScript: script, createElement: () => { const el = { style: {}, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } }; return el; } };
  vm.runInNewContext(js, { document: doc, URL, window: { addEventListener: (t, fn) => { listeners[t] = fn; }, console } });
  assert.equal(made.length, 1);
  assert.equal(made[0].src, `https://app.example.com/b/${token}?embed=1`);
  assert.equal(made[0].attrs.sandbox, R.EMBED_SANDBOX);
  listeners.message({ origin: 'https://evil.example.net', source: made[0].contentWindow, data: { rhBookingHeight: 900 } });
  assert.notEqual(made[0].style.height, '900px', 'another origin cannot resize it');
  made[0].contentWindow = {};
  listeners.message({ origin: 'https://app.example.com', source: made[0].contentWindow, data: { rhBookingHeight: 900 } });
  assert.equal(made[0].style.height, '900px');
  listeners.message({ origin: 'https://app.example.com', source: made[0].contentWindow, data: { rhBookingHeight: 99999 } });
  assert.equal(made[0].style.height, '900px', 'an absurd height is ignored');
});

// ---------------- consent, cut-off ----------------
test('consent line: one trimmed line up to 500 characters; only a ticked box counts', () => {
  assert.equal(R.cleanConsent('  I agree   to be   contacted. '), 'I agree to be contacted.');
  assert.equal(R.cleanConsent(''), '');
  throwsMsg(() => R.cleanConsent('x'.repeat(501)), /500/);
  for (const v of ['1', 'on', 'true', true, 1, 'yes', ['0', '1']]) assert.equal(R.consentGiven(v), true, String(v));
  for (const v of ['', '0', 'off', false, undefined, null, 'no', ['1', '0']]) assert.equal(R.consentGiven(v), false, String(v));
});
test('cut-off: no change inside N hours of the start; 0 means always allowed', () => {
  const now = Date.parse('2027-01-04T12:00:00Z');
  assert.equal(R.cutoffProblem(0, now + 60000, now), null);
  assert.equal(R.cutoffProblem(24, now + 25 * 3600000, now), null);
  assert.match(R.cutoffProblem(24, now + 23 * 3600000, now), /Changes close 24 hours before/);
  assert.match(R.cutoffProblem(1, now + 30 * 60000, now), /1 hour before/);
  assert.match(R.cutoffProblem(24, now - 3600000, now), /Changes close/, 'a past appointment cannot be changed from the link either');
  assert.equal(R.cleanCutoff(''), 0);
  assert.equal(R.cleanCutoff('48'), 48);
  for (const bad of [-1, 721, 1.5, 'x']) throwsMsg(() => R.cleanCutoff(bad), /0 to 720/);
});

// ---------------- messages per calendar (GHL-066, D-A2-041) ----------------
test('messages: four kinds by four channels, defaults per channel, an email needs a subject, a reminder 5 minutes to 30 days, WhatsApp by approved template name', () => {
  assert.deepEqual(R.NOTICE_KINDS, ['confirmation', 'reschedule', 'cancel', 'reminder']);
  assert.deepEqual(R.NOTICE_CHANNELS, ['email', 'sms', 'whatsapp', 'inapp']);
  for (const k of R.NOTICE_KINDS) for (const ch of R.NOTICE_CHANNELS) {
    const d = R.defaultNotice(k, ch);
    assert.ok(d.body.length > 10, `${k}/${ch} has a body`);
    assert.equal(!!d.subject, ch === 'email' || ch === 'inapp', `${k}/${ch} subject only where it is shown`);
    for (const v of [...(d.subject + d.body).matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1])) assert.ok(R.NOTICE_VARS.includes(v), `${v} is a known field`);
  }
  assert.equal(R.defaultNotice('reminder', 'sms').offset_minutes, 1440);
  const n = R.cleanNotice({ kind: 'reminder', channel: 'email', subject: 'Soon', body: 'See you {{when}}', offset_minutes: '120', enabled: '1' });
  assert.deepEqual([n.kind, n.channel, n.offset_minutes, n.enabled, n.subject], ['reminder', 'email', 120, 1, 'Soon']);
  assert.equal(R.cleanNotice({ kind: 'confirmation', channel: 'sms', body: 'Hi', subject: 'ignored' }).subject, '', 'a text has no subject');
  assert.equal(R.cleanNotice({ kind: 'confirmation', channel: 'sms', body: 'Hi' }).enabled, 0, 'a new message starts off');
  assert.equal(R.cleanNotice({ kind: 'confirmation', channel: 'sms', body: 'Hi', offset_minutes: 99 }).offset_minutes, 0, 'only a reminder has an offset');
  for (const bad of [{ kind: 'x', channel: 'email', body: 'a', subject: 'b' }, { kind: 'cancel', channel: 'fax', body: 'a' }, { kind: 'cancel', channel: 'email', body: 'a', subject: '' }, { kind: 'cancel', channel: 'sms', body: '' },
    { kind: 'cancel', channel: 'sms', body: 'x'.repeat(1501) }, { kind: 'reminder', channel: 'sms', body: 'a', offset_minutes: 4 }, { kind: 'reminder', channel: 'sms', body: 'a', offset_minutes: 43201 }, { kind: 'cancel', channel: 'whatsapp', body: 'a', wa_template: 'Bad Name!' }]) throwsMsg(() => R.cleanNotice(bad), /.+/);
  assert.equal(R.cleanNotice({ kind: 'cancel', channel: 'whatsapp', body: 'a', wa_template: 'booking_cancelled:en_US' }).wa_template, 'booking_cancelled:en_US');
  assert.equal(R.cleanNotice({ kind: 'cancel', channel: 'sms', body: 'a', wa_template: 'booking_cancelled' }).wa_template, '', 'only WhatsApp carries a template');
  const kept = R.cleanNotice({ body: 'New words' }, { kind: 'cancel', channel: 'email', subject: 'Old', body: 'Old words', enabled: 1, offset_minutes: 0, wa_template: '' });
  assert.deepEqual([kept.subject, kept.body, kept.enabled], ['Old', 'New words', 1], 'an edit keeps what it does not change');
});
test('message fields: known fields are filled, unknown ones vanish, nothing is evaluated', () => {
  const vars = { name: 'Dana Fixture', first_name: 'Dana', calendar: 'Roof check', when: 'Tue 9:00 AM', manage_link: 'https://app.example.com/b/x/manage/1?t=y', meeting: '', business: 'Roof check' };
  assert.equal(R.renderNotice('Hi {{ first_name }}, {{calendar}} at {{when}}. {{manage_link}}{{meeting}}', vars), 'Hi Dana, Roof check at Tue 9:00 AM. https://app.example.com/b/x/manage/1?t=y');
  assert.equal(R.renderNotice('{{secret}} {{constructor}} {{__proto__}} ${1+1} {{ when }}', vars), '   ${1+1} Tue 9:00 AM');
  assert.equal(R.renderNotice(null, vars), '');
});
test('the manage link is the same HMAC the booking receipt carries, and the job names match between the queue and the worker', () => {
  const cal = { token: 'd'.repeat(32), booking_secret: 'e'.repeat(64) };
  const appt = { id: 7, request_key: '11111111-1111-4111-8111-111111111111' };
  assert.equal(manageLinkPath(cal, appt), `/b/${cal.token}/manage/7?t=${R.manageToken(cal.booking_secret, 7, appt.request_key)}`);
  assert.equal(NOTICE_JOB, NOTIFY_JOB);
  assert.equal(sourceLabel({ source_type: 'calendar', source_name: 'Roof check' }), 'Sent by calendar "Roof check"');
});

// ---------------- global settings (F-219) ----------------
test('workspace calendar settings: defaults, switches, a primary calendar that is a real id', () => {
  assert.deepEqual(R.DEFAULT_SETTINGS, { primary_calendar_id: null, allow_contact_creation: 1, raise_triggers: 1, check_conflicts: 0 });
  assert.deepEqual(R.cleanSettings({ primary_calendar_id: '5', allow_contact_creation: '0', check_conflicts: '1' }), { primary_calendar_id: 5, allow_contact_creation: 0, raise_triggers: 1, check_conflicts: 1 });
  assert.equal(R.cleanSettings({ primary_calendar_id: '' }, { primary_calendar_id: 4 }).primary_calendar_id, null);
  assert.equal(R.cleanSettings({}, { primary_calendar_id: 4, raise_triggers: 0 }).raise_triggers, 0, 'a key left out keeps what was saved');
  for (const bad of ['0', '-3', 'abc', '1.5']) throwsMsg(() => R.cleanSettings({ primary_calendar_id: bad }), /calendars/);
});

// ---------------- troubleshooter (D-A2-035) ----------------
test('troubleshooter: says what blocks a calendar in plain words, and says so when nothing does', () => {
  const clean = R.explain({ deleted: false, active: true, windows: 5, team: false, members: 0, leadMinutes: 0 });
  assert.deepEqual(clean.map((f) => f.level), ['ok']);
  const bad = R.explain({ deleted: true, active: false, windows: 0, date: '2027-01-05', weekdayName: 'Tuesday', dayOpen: false, slots: 0, team: true, members: 0, leadMinutes: 60, blocks: 2 });
  const text = bad.map((f) => f.text).join(' | ');
  assert.match(text, /deleted/); assert.match(text, /paused/); assert.match(text, /No opening hours/); assert.match(text, /no members/); assert.match(text, /No open times on 2027-01-05/); assert.match(text, /2 blocked times/);
  assert.ok(bad.some((f) => f.level === 'problem') && !bad.some((f) => /Nothing blocks/.test(f.text)));
  const team = R.explain({ deleted: false, active: true, windows: 5, date: '2027-01-05', weekdayName: 'Tuesday', dayOpen: true, slots: 6, team: true, members: 2, memberRows: [{ email: 'a@example.com', active: false }, { email: 'b@example.com', active: true, ownHours: true, dayOpen: false, externalError: 'token expired' }], ownerConnection: { ok: false, provider: 'outlook', error: 'revoked' }, leadMinutes: 0, reason: 'That time is outside the calendar\'s opening hours' });
  const t = team.map((f) => f.text).join(' | ');
  assert.match(t, /a@example\.com is deactivated/); assert.match(t, /b@example\.com has their own hours and none on 2027-01-05/); assert.match(t, /token expired/); assert.match(t, /needs attention: revoked/); assert.match(t, /6 open times/); assert.match(t, /outside the calendar's opening hours/);
});

// ---------------- the visitor's time zone (D-A2-034) ----------------
test('visitor zone: real IANA names only; labels follow the zone', () => {
  for (const z of ['America/New_York', 'Europe/London', 'Asia/Kolkata', 'UTC', 'America/Argentina/Buenos_Aires']) assert.equal(R.validZone(z), true, z);
  for (const z of ['', 'Mars/Base', 'America/New_York; drop', '<script>', 'x'.repeat(70), '../etc', 123, null]) assert.equal(R.validZone(z), false, String(z));
  assert.match(R.labelIn('2027-01-05T14:00:00.000Z', 'America/New_York'), /9:00\s?AM/);
  assert.match(R.labelIn('2027-01-05T14:00:00.000Z', 'Europe/London'), /2:00\s?PM/);
  assert.ok(R.COMMON_ZONES.every((z) => R.validZone(z)));
});

// ---------------- the window through the real schedule check (D-A2-024) ----------------
test('scheduleProblem: the open-days window ends after the Nth open day, the calendar-day window after N days; both read in the calendar zone', async () => {
  const { scheduleProblem, safeCalendar } = await import('../src/crm/calendar.js');
  const week = JSON.stringify([1, 2, 3, 4, 5].map((day) => ({ day, start: 540, end: 1020 })));
  const base = { active: 1, lead_minutes: 0, timezone: 'America/New_York', availability: week, duration_minutes: 30, slot_interval_minutes: 30, buffer_minutes: 0, max_advance_days: 5, range_start: null, range_end: null };
  const now = Date.parse('2027-01-04T15:00:00Z'); // Monday 10:00 in New York
  const at = (date) => Date.parse(`${date}T16:00:00Z`); // 11:00 New York in winter
  assert.equal(scheduleProblem({ ...base, count_open_days: 0 }, at('2027-01-08'), now), null, 'Friday is inside 5 calendar days');
  assert.match(scheduleProblem({ ...base, count_open_days: 0 }, at('2027-01-11'), now), /5 days ahead/);
  assert.equal(scheduleProblem({ ...base, count_open_days: 1 }, at('2027-01-11'), now), null, 'Monday the 11th is the 5th open day');
  assert.match(scheduleProblem({ ...base, count_open_days: 1 }, at('2027-01-12'), now), /5 open days ahead/);
  assert.equal(scheduleProblem({ ...base, max_advance_days: 0, count_open_days: 1 }, at('2027-02-02'), now), null, 'no window set: the old one-year limit');
  const sc = safeCalendar({ id: 1, token: 'a'.repeat(32), booking_secret: 'x', name: 'n', description: '', availability: week, questions: '[]', active: 1, durations: '30,60', meeting_locations: '[{"id":"l1","type":"phone","label":"Phone call","value":""}]', embed_origins: 'https://www.example.com', slug: 'roof-check', deleted_at: null, show_seats: 0, count_open_days: 1 });
  assert.equal(sc.booking_secret, undefined);
  assert.deepEqual([sc.durations_list, sc.locations.length, sc.embed_origin_list, sc.slug, sc.show_seats, sc.count_open_days, sc.deleted], [[30, 60], 1, ['https://www.example.com'], 'roof-check', false, true, false]);
  const broken = safeCalendar({ id: 2, token: 'b'.repeat(32), booking_secret: 'x', name: 'n', description: '', availability: week, questions: '[]', active: 1, durations: 'garbage', meeting_locations: '{nope', embed_origins: '*' });
  assert.deepEqual([broken.durations_list, broken.locations, broken.embed_origin_list], [[], [], []], 'bad stored values never break a page');
});

// ---------------- the public addresses ----------------
test('public paths: the readable booking address and the embed loader open logged out, and nothing broader does', async () => {
  const { isPublicPath } = await import('../src/security.js');
  const tok = 'a'.repeat(32); const key = 'b'.repeat(16);
  for (const p of [`/b/${tok}`, `/b/${tok}/embed.js`, `/b/${tok}/manage/12`, `/book/${key}`, `/book/${key}/roof-check`]) assert.equal(isPublicPath(p), true, p);
  for (const p of [`/b/${tok}/embed.jsx`, `/b/${tok}/embed`, `/b/short/embed.js`, `/book`, `/book/`, `/book/${key}/roof-check/x`, `/book/${key}/Roof_Check`, `/book/${'b'.repeat(15)}/roof-check`, `/book/${'b'.repeat(17)}`, `/book/${key}/ab`, '/booking', '/crm/calendar-tools']) assert.equal(isPublicPath(p), false, p);
});
