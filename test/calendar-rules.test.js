// GHL parity lane 4: the pure scheduling rules behind round-robin / collective teams, recurring appointments and
// custom booking questions. No database: these run anywhere.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zonedParts, wallToInstant, addMonths, expandRecurrence, freeMembers, chooseMember, overlaps, parseQuestions, questionsToText, checkAnswers } from '../src/crm/calendar-rules.js';

const NY = 'America/New_York';
const iso = (ms) => new Date(ms).toISOString();

test('wallToInstant: normal day, skipped hour moves forward, repeated hour takes the first', () => {
  assert.equal(iso(wallToInstant('2026-07-01', 9 * 60, NY).ms), '2026-07-01T13:00:00.000Z');
  assert.equal(iso(wallToInstant('2026-12-01', 9 * 60, NY).ms), '2026-12-01T14:00:00.000Z');
  // 2026-03-08: clocks go 02:00 -> 03:00, so 02:30 does not exist and lands on 03:00 EDT (07:00Z).
  const gap = wallToInstant('2026-03-08', 2 * 60 + 30, NY);
  assert.equal(iso(gap.ms), '2026-03-08T07:00:00.000Z'); assert.equal(gap.shifted, true);
  // 2026-11-01: clocks go 02:00 -> 01:00, so 01:30 happens twice; the first (EDT, 05:30Z) wins.
  const twice = wallToInstant('2026-11-01', 60 + 30, NY);
  assert.equal(iso(twice.ms), '2026-11-01T05:30:00.000Z'); assert.equal(twice.shifted, false);
  // A half-hour zone and a zone without DST.
  assert.equal(iso(wallToInstant('2026-06-01', 9 * 60, 'Asia/Kolkata').ms), '2026-06-01T03:30:00.000Z');
  assert.equal(iso(wallToInstant('2026-06-01', 9 * 60, 'Asia/Tokyo').ms), '2026-06-01T00:00:00.000Z');
});

test('expandRecurrence: weekly series keeps 9:00 local across both DST changes', () => {
  const start = Date.parse('2026-02-25T14:00:00Z'); // 9:00 EST
  const out = expandRecurrence({ startMs: start, tz: NY, freq: 'weekly', count: 52 });
  assert.equal(out.length, 52); assert.equal(out[0].ms, start);
  for (const o of out) assert.equal(zonedParts(o.ms, NY).minute, 9 * 60, `${o.date} is 9:00 local`);
  const hours = new Set(out.map((o) => new Date(o.ms).getUTCHours()));
  assert.deepEqual([...hours].sort(), [13, 14], 'UTC hour moves by one with daylight saving');
  // Mar 8 2026 and Nov 1 2026 are the two changes inside the series window.
  assert.equal(iso(out.find((o) => o.date === '2026-03-04').ms), '2026-03-04T14:00:00.000Z');
  assert.equal(iso(out.find((o) => o.date === '2026-03-11').ms), '2026-03-11T13:00:00.000Z');
});

test('expandRecurrence: daily across fall-back, interval, and a time that falls in the skipped hour', () => {
  const daily = expandRecurrence({ startMs: Date.parse('2026-10-30T13:00:00Z'), tz: NY, freq: 'daily', count: 4 });
  assert.deepEqual(daily.map((o) => iso(o.ms)), ['2026-10-30T13:00:00.000Z', '2026-10-31T13:00:00.000Z', '2026-11-01T14:00:00.000Z', '2026-11-02T14:00:00.000Z']);
  const every2 = expandRecurrence({ startMs: Date.parse('2026-06-01T13:00:00Z'), tz: NY, freq: 'weekly', interval: 2, count: 3 });
  assert.deepEqual(every2.map((o) => o.date), ['2026-06-01', '2026-06-15', '2026-06-29']);
  // 02:30 daily from Mar 7 2026: the 8th has no 02:30, so that occurrence moves to 03:00 and is marked shifted.
  const gap = expandRecurrence({ startMs: Date.parse('2026-03-07T07:30:00Z'), tz: NY, freq: 'daily', count: 3 });
  assert.deepEqual(gap.map((o) => [iso(o.ms), o.shifted]), [['2026-03-07T07:30:00.000Z', false], ['2026-03-08T07:00:00.000Z', true], ['2026-03-09T06:30:00.000Z', false]]);
});

test('expandRecurrence: monthly keeps the day of month and clamps short months without drifting', () => {
  assert.equal(addMonths('2027-01-31', 1), '2027-02-28');
  assert.equal(addMonths('2028-01-31', 1), '2028-02-29');
  assert.equal(addMonths('2027-01-31', 2, 31), '2027-03-31');
  assert.equal(addMonths('2026-11-15', 3), '2027-02-15');
  const m = expandRecurrence({ startMs: Date.parse('2027-01-31T14:00:00Z'), tz: NY, freq: 'monthly', count: 4 });
  assert.deepEqual(m.map((o) => o.date), ['2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30']);
  for (const o of m) assert.equal(zonedParts(o.ms, NY).minute, 9 * 60);
});

test('expandRecurrence refuses bad input', () => {
  const base = { startMs: Date.parse('2026-06-01T13:00:00Z'), tz: NY, freq: 'weekly', count: 3 };
  assert.throws(() => expandRecurrence({ ...base, freq: 'yearly' }), /daily, weekly or monthly/);
  assert.throws(() => expandRecurrence({ ...base, count: 1 }), /2 to 52/);
  assert.throws(() => expandRecurrence({ ...base, count: 53 }), /2 to 52/);
  assert.throws(() => expandRecurrence({ ...base, interval: 0 }), /1 to 12/);
  assert.throws(() => expandRecurrence({ ...base, count: 2.5 }), /2 to 52/);
});

test('team picking: free members, least-recent and equal distribution are deterministic', () => {
  const busy = new Map([[1, [{ s: 1000, e: 2000 }]], [2, []], [3, [{ s: 5000, e: 6000 }]]]);
  assert.equal(overlaps(busy.get(1), 1500, 2500), true);
  assert.equal(overlaps(busy.get(1), 2000, 3000), false, 'touching ranges do not overlap');
  const team = [{ user_id: 1 }, { user_id: 2 }, { user_id: 3, open: (ms) => ms >= 9000 }];
  assert.deepEqual(freeMembers(team, busy, 1500, 2500, 1500).map((m) => m.user_id), [2], 'member 1 is busy, member 3 is outside their own hours');
  assert.deepEqual(freeMembers(team, busy, 9000, 9500, 9000).map((m) => m.user_id), [1, 2, 3]);

  assert.equal(chooseMember([], new Map()), null);
  assert.equal(chooseMember([3, 1, 2], new Map()), 1, 'nobody booked yet: lowest id');
  // member 1: 2 bookings, last #2. member 2: 1 booking, last #3. member 3 never booked.
  const stats = new Map([[1, { n: 2, last: 2 }], [2, { n: 1, last: 3 }]]);
  assert.equal(chooseMember([1, 2], stats, 'least_recent'), 1, 'member 1 went longest without a booking');
  assert.equal(chooseMember([1, 2], stats, 'equal'), 2, 'member 2 has fewer bookings');
  assert.equal(chooseMember([1, 2, 3], stats, 'least_recent'), 3, 'a never-booked member goes first');
  assert.equal(chooseMember([1, 2, 3], stats, 'equal'), 3);
  assert.equal(chooseMember([1, 2], new Map([[1, { n: 1, last: 5 }], [2, { n: 1, last: 4 }]]), 'equal'), 2, 'equal counts: longest since last');
});

test('booking questions: parse, render back, validate answers', () => {
  const qs = parseQuestions('Roof age*: Under 10, 10 to 20, Over 20\nGate code\n\nAnything else?');
  assert.deepEqual(qs.map((q) => [q.id, q.label, q.type, q.required, q.options.length]), [['q1', 'Roof age', 'select', true, 3], ['q2', 'Gate code', 'text', false, 0], ['q3', 'Anything else?', 'text', false, 0]]);
  assert.equal(questionsToText(qs), 'Roof age*: Under 10, 10 to 20, Over 20\nGate code\nAnything else?');
  assert.deepEqual(parseQuestions(qs), qs, 'round trip');
  assert.deepEqual(parseQuestions(JSON.stringify([{ label: 'A', required: true }])).map((q) => q.required), [true]);
  assert.deepEqual(parseQuestions(''), []);
  assert.throws(() => parseQuestions('A\na'), /twice/);
  assert.throws(() => parseQuestions(Array.from({ length: 11 }, (_, i) => `Q${i}`).join('\n')), /up to 10/);
  assert.throws(() => parseQuestions([{ label: 'x'.repeat(121) }]), /120/);

  assert.deepEqual(checkAnswers(qs, { q1: 'Over 20', q2: ' 4455 ' }, { enforce: true }), [{ id: 'q1', label: 'Roof age', value: 'Over 20' }, { id: 'q2', label: 'Gate code', value: '4455' }]);
  assert.throws(() => checkAnswers(qs, { q2: 'x' }, { enforce: true }), /Please answer: Roof age/);
  assert.deepEqual(checkAnswers(qs, {}, { enforce: false }), [], 'staff may skip required questions');
  assert.throws(() => checkAnswers(qs, { q1: 'Never' }), /Choose one of the listed answers/);
  assert.throws(() => checkAnswers(qs, { q2: 'x'.repeat(501) }), /too long/);
  assert.deepEqual(checkAnswers(qs, { 'Roof age': 'Under 10' }).map((a) => a.value), ['Under 10'], 'answers may be keyed by label');
});
