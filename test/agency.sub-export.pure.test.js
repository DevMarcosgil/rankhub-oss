// GHL parity W7.2 (no database): the agency sub-account list export. Filter, row shape, and the formula guard on a name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const X = await import('../src/agency/sub-export.js');
const { toCsv } = await import('../src/util/csv.js');

const ROWS = [
  { id: 4, name: 'Acme Roofing', plan_name: 'Pro', saas_status: 'active', users: 2, created_at: new Date('2026-03-05T12:00:00Z') },
  { id: 5, name: 'beta gutters', plan_name: null, saas_status: null, users: 0, created_at: '2026-04-01 09:30:00' },
  { id: 6, name: '=HYPERLINK("http://x.example")', plan_name: null, saas_status: null, users: 1, created_at: null },
];

test('the name filter is case-insensitive "contains" and an empty filter keeps every row', () => {
  assert.deepEqual(X.filterSubs(ROWS, {}).map((r) => r.id), [4, 5, 6]);
  assert.deepEqual(X.filterSubs(ROWS, { name: '  ACME ' }).map((r) => r.id), [4]);
  assert.deepEqual(X.filterSubs(ROWS, { name: 'gutter' }).map((r) => r.id), [5]);
  assert.deepEqual(X.filterSubs(ROWS, { name: 'nobody' }), []);
});

test('rows carry plan, subscription, users and a date only; no placeholders for missing values', () => {
  const out = X.subAccountRows(ROWS);
  assert.deepEqual(out[0], { id: 4, name: 'Acme Roofing', plan: 'Pro', subscription: 'active', users: 2, created: '2026-03-05' });
  assert.deepEqual(out[1], { id: 5, name: 'beta gutters', plan: 'No plan', subscription: 'none', users: 0, created: '2026-04-01' });
  assert.equal(out[2].created, '', 'a missing date is blank, not an invalid date');
});

test('the CSV has the header row, one line per account, and a formula-looking name is neutralised', () => {
  const csv = toCsv(X.SUB_EXPORT_COLUMNS, X.subAccountRows(ROWS));
  const lines = csv.trim().split('\r\n');
  assert.equal(lines[0], 'ID,Account,Plan,Subscription status,Users,Created');
  assert.equal(lines.length, 4);
  assert.ok(lines[1].startsWith('4,Acme Roofing,Pro,active,2,2026-03-05'));
  assert.ok(lines[3].includes(`"'=HYPERLINK(""http://x.example"")"`), 'the leading = gets an apostrophe and the quotes are doubled');
});
