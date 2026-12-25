// Snapshot integrity only. These tests make no product coverage claims and
// require neither Drive access nor the private exports used to generate it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const path = new URL('../docs/parity/evidence-2026-12-12/index.csv', import.meta.url);
const parse = () => {
  const [header, ...lines] = readFileSync(path, 'utf8').trimEnd().split('\n');
  const keys = header.split(',');
  return lines.map(line => {
    const values = line.split(',');
    assert.equal(values.length, keys.length);
    assert.ok(values.every(v => !/^\s*[=+@-]/.test(v) && !/["\r\n]/.test(v)), 'portable spreadsheet cell');
    return Object.fromEntries(keys.map((key,i) => [key,values[i]]));
  });
};

test('trace each export row once, including unnumbered additions and repeated API paths', () => {
  const rows = parse();
  assert.equal(rows.length, 1110);
  assert.equal(new Set(rows.map(r => r.row)).size, rows.length);
  for (const [source,count] of Object.entries({ missing:407, future:512, ai:191 })) {
    assert.equal(rows.filter(r => r.register === source).length, count);
  }
  assert.equal(rows.filter(r => r.register_id === '').length, 8);
  assert.equal(new Set(rows.filter(r => /^\d+$/.test(r.register_id)).map(r => r.register_id)).size, 911);
  const sem = rows.filter(r => r.lane === 'Semrush');
  assert.equal(new Set(sem.map(r => r.ledger)).size, 90);
  assert.equal(sem.filter(r => r.source_id === '/apis/v4/local/v1/locations').length, 2);
  assert.equal(rows.filter(r => r.rank).length, 15);
});

test('keep historical verdicts, literal matches, reviewer leads and verification separate', () => {
  const rows = parse();
  for (const row of rows) {
    assert.ok(row.review && row.source_state);
    assert.doesNotMatch(row.review, /complete|passed|done|built|verified/i);
    for (const type of ['implementation','test','docs','migration']) {
      assert.equal(Boolean(row[type]), Number(row[type + '_files']) > 0);
      if (row[type]) assert.match(row[type], /:\d+$/);
    }
    if (row.test_import) {
      assert.match(row.test_import, /^test\/.+\.test\.m?js:\d+$/);
      assert.ok(row.import_target);
      assert.doesNotMatch(row.import_target, /^src\/(?:config|app)\.js$/);
    }
    if (row.ledger) assert.match(row.ledger, /^docs\/.+:\d+$/);
    if (!row.source_id) assert.equal(row.implementation, '');
  }
  assert.ok(rows.some(r => r.test && r.implementation));
  assert.ok(rows.some(r => !r.implementation && r.candidate));
  assert.ok(rows.some(r => !r.implementation && !r.test && !r.candidate));
});

test('keep under-specified and historical rows visible without overstating the evidence', () => {
  const rows = parse();
  const rank = rows.find(r => r.source_id === 'rank');
  assert.equal(rank.implementation, '', 'common words cannot identify a specific API');
  assert.equal(rows.filter(r => r.section === 'cantmake' && r.source_state === 'partial').length, 6);
  assert.equal(rows.find(r => r.source_id === 'GHL-195*').test, '');
  assert.equal(rows.find(r => r.source_id === 'JOBBER-BOOKING').candidate, 'src/field/booking-link.js');
  assert.ok(rows.some(r => r.test_import && !r.test));
});
