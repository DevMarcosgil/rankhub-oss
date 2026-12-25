// test/crm.rental-ics-laneb.pure.test.js: lane B D-A2-098, reading a calendar export (.ics) into blocked nights. No database, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseIcs, blockSpan, dateOf } from '../src/crm/rental-ics.js';

const cal = (...events) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Example//Test//EN', ...events.flat(), 'END:VCALENDAR'].join('\r\n');
const ev = (lines) => ['BEGIN:VEVENT', ...lines, 'END:VEVENT'];

test('all-day events become blocks from the first night to the night before check-out; folded lines and escapes are read', () => {
  const text = cal(
    ev(['UID:abc-1@example.com', 'DTSTART;VALUE=DATE:20261204', 'DTEND;VALUE=DATE:20261207', 'SUMMARY:Reserved']),
    ev(['UID:abc-2@example.com', 'DTSTART;VALUE=DATE:20261201', 'DTEND;VALUE=DATE:20261202', 'SUMMARY:Owner\\, maintenance', ' stay']),
  );
  const { events, skipped } = parseIcs(text);
  assert.equal(skipped, 0);
  assert.deepEqual(events.map((e) => e.uid), ['abc-2@example.com', 'abc-1@example.com'], 'sorted by start');
  assert.equal(events[0].summary, 'Owner, maintenancestay', 'a folded line joins without the fold space');
  assert.deepEqual(blockSpan(events[1]), { start_date: '2026-12-04', end_date: '2026-12-06' });
  assert.deepEqual(blockSpan(events[0]), { start_date: '2026-12-01', end_date: '2026-12-01' });
});

test('date-time starts, a missing end, cancelled events, bad dates and a repeated UID', () => {
  const { events, skipped } = parseIcs(cal(
    ev(['UID:t1', 'DTSTART:20261210T150000Z', 'SUMMARY:Timed']),
    ev(['UID:x', 'DTSTART;VALUE=DATE:20261212', 'DTEND;VALUE=DATE:20261214', 'STATUS:CANCELLED']),
    ev(['UID:bad', 'DTSTART;VALUE=DATE:20261340']),
    ev(['UID:dup', 'DTSTART;VALUE=DATE:20261220', 'DTEND;VALUE=DATE:20261221']),
    ev(['UID:dup', 'DTSTART;VALUE=DATE:20261222', 'DTEND;VALUE=DATE:20261224']),
    ev(['DTSTART;VALUE=DATE:20261230', 'DTEND;VALUE=DATE:20261231', 'SUMMARY:No uid']),
  ));
  assert.equal(skipped, 2, 'the cancelled event and the impossible date');
  const t1 = events.find((e) => e.uid === 't1');
  assert.deepEqual(blockSpan(t1), { start_date: '2026-12-10', end_date: '2026-12-10' }, 'no end: one night');
  assert.equal(events.filter((e) => e.uid === 'dup').length, 1);
  assert.equal(events.find((e) => e.uid === 'dup').start, '2026-12-22', 'the last copy of a UID wins');
  assert.match(events.find((e) => e.summary === 'No uid').uid, /^nouid:2026-12-30:2026-12-31:/);
  assert.equal(dateOf('20260229'), null, 'not a leap year');
  assert.equal(dateOf('20280229'), '2028-02-29');
});

test('text that is not a calendar, empty text and an oversized file are refused with a plain message', () => {
  const refuses = (v, re) => assert.throws(() => parseIcs(v), (e) => e.crm === true && e.statusCode === 400 && re.test(e.message));
  refuses('', /Paste the calendar file/);
  refuses('hello world', /not a calendar file/);
  refuses(`BEGIN:VCALENDAR\n${'X'.repeat(1_000_001)}`, /over 1 MB/);
});
