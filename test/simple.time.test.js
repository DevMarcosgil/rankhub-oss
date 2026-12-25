// test/simple.time.test.js — no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fmtLocal } from '../src/time.js';

test('fmtLocal renders Kentucky local time without a UTC suffix', () => {
  assert.equal(fmtLocal('2026-10-04T13:46:00Z'), 'Oct 4, 9:46 AM');
  assert.equal(fmtLocal('2026-10-04T13:46:00Z', 'America/New_York', 'date'), 'Oct 4, 2026');
  assert.equal(fmtLocal(null), '—');
  assert.equal(fmtLocal('not a date'), '—');
});
