// test/field.dashboard-days.pure.test.js — the dashboard's 14-day series uses one business-day (America/New_York) boundary.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { businessDays, businessDay } = await import('../src/field/store.js');

const isDistinctConsecutive = (days) => days.every((d, i) => i === 0 || Date.parse(d) - Date.parse(days[i - 1]) === 86400000);

test('businessDays: 04:30Z on 2026-11-08 is still 2026-11-07 in Eastern and gives 14 distinct days', () => {
  const now = new Date('2026-11-08T04:30:00Z');
  const days = businessDays(14, now);
  assert.equal(days.length, 14);
  assert.equal(new Set(days).size, 14);
  assert.equal(days[13], '2026-11-07');
  assert.equal(days[13], businessDay(now).date);
  assert.equal(days[0], '2026-10-25');
  assert.ok(isDistinctConsecutive(days));
});

test('businessDays: 14 distinct consecutive days at every hour across the November and March clock changes', () => {
  for (const start of ['2026-10-30T00:00:00Z', '2026-11-08T00:00:00Z', '2027-03-07T00:00:00Z', '2027-03-21T00:00:00Z']) {
    for (let h = 0; h < 24 * 14; h++) {
      const now = new Date(Date.parse(start) + h * 3600000);
      const days = businessDays(14, now);
      assert.equal(days.length, 14, now.toISOString());
      assert.equal(new Set(days).size, 14, now.toISOString());
      assert.ok(isDistinctConsecutive(days), now.toISOString());
      assert.equal(days[13], businessDay(now).date, now.toISOString());
    }
  }
});

test('the old 24-hour stepping would have repeated a day for that clock time (regression guard)', () => {
  const now = new Date('2026-11-08T04:30:00Z');
  const old = new Set(Array.from({ length: 14 }, (_, i) => businessDay(new Date(now - i * 86400000)).date));
  assert.equal(old.size, 13);
  assert.equal(new Set(businessDays(14, now)).size, 14);
});
