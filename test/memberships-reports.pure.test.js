// GHL parity wave 8 (W8.1), courses: the pure rules of the membership reports and the copy/announce helpers (no database).
// The report numbers themselves are proven against a real database in test/memberships.reports.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pct, REPORT_TABLES } from '../src/memberships/reports.js';
import { csvCell, toCsv } from '../src/util/csv.js';

test('a percentage rounds to a whole number and is 0 when there is nothing to divide by', () => {
  assert.equal(pct(1, 3), 33);
  assert.equal(pct(2, 3), 67);
  assert.equal(pct(3, 3), 100);
  assert.equal(pct(0, 0), 0, 'no learners is 0%, not NaN');
  assert.equal(pct(null, 4), 0, 'a missing count is 0');
  assert.equal(pct('2', '4'), 50, 'counts that come back as strings from MariaDB still divide');
});

test('every report table names its columns and the CSV keeps them in order', () => {
  assert.deepEqual(REPORT_TABLES.map((t) => t.key), ['courses', 'lessons', 'quizzes', 'members', 'credentials']);
  for (const t of REPORT_TABLES) assert.ok(t.columns.length >= 3 && t.columns.every((c) => c.key && c.label), t.key);
  const csv = toCsv([{ key: 'name', label: 'Member' }, { key: 'note', label: 'Note' }], [{ name: '=HYPERLINK("x")', note: 'a, "b"' }]);
  assert.equal(csv, 'Member,Note\r\n"\'=HYPERLINK(""x"")","a, ""b"""\r\n', 'a formula cell gets a leading apostrophe, and a cell with quotes or commas is quoted');
  assert.equal(csvCell(null), '');
});
