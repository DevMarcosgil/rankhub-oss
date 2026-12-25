// test/field.sheet-sync.pure.test.js — the pure parts of the Roofing Books two-way sync (src/field/sheet-sync.js):
// canonical cell values, the sheet link, Tally's quiet minutes, quota backoff, header-by-name parsing, Tally's append
// row rule, line pairing and the three-way merge. No database, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const s = await import('../src/field/sheet-sync.js');
const { colLetter, quoteTab } = await import('../src/integrations/sheets.js');

test('canonical values: the sheet dress and the app column meet in one form', () => {
  assert.equal(s.canonSheet('money', '$1,250.00'), '125000');
  assert.equal(s.canonSheet('money', '1250'), '125000');
  assert.equal(s.canonApp('money', 125000), '125000');
  assert.equal(s.canonSheet('money', ''), '');
  assert.match(s.canonSheet('money', '3500 estimate 2000'), /^!/, 'an ambiguous price is unreadable, never guessed');
  assert.equal(s.canonSheet('date', '10/2/2026'), '2026-10-02');
  assert.equal(s.canonSheet('date', '10/2/26'), '2026-10-02');
  assert.equal(s.canonSheet('date', '2026-09-05 16:56:09'), '2026-09-05');
  assert.equal(s.canonApp('date', new Date('2026-10-02T00:00:00Z')), '2026-10-02');
  assert.match(s.canonSheet('date', '2/30/2026'), /^!/);
  assert.equal(s.canonSheet('squares', '28.0'), '28');
  assert.equal(s.canonApp('squares', '28.00'), '28');
  assert.equal(s.canonSheet('status', 'cancelled'), 'Canceled');
  assert.equal(s.canonSheet('status', 'in progress'), 'In Progress');
  assert.match(s.canonSheet('status', 'Waiting'), /^!/);
  assert.equal(s.canonSheet('status', 'Waiting', [...['Needs Bid'], 'Waiting']), 'Waiting', 'a custom workflow status is valid');
  assert.equal(s.canonSheet('type', 'reroof'), 'Reroof');
  assert.equal(s.canonSheet('text', '  1 Elm St '), '1 Elm St');
});

test('what is typed into the sheet parses back to the same canonical value', () => {
  assert.equal(s.sheetCell('money', '125000'), '1250.00');
  assert.equal(s.canonSheet('money', s.sheetCell('money', '125000')), '125000');
  assert.equal(s.sheetCell('date', '2026-10-02'), '10/2/2026');
  assert.equal(s.canonSheet('date', s.sheetCell('date', '2026-10-02')), '2026-10-02');
  assert.equal(s.sheetCell('text', '=HYPERLINK("x")'), `'=HYPERLINK("x")`, 'text that looks like a formula is kept as text');
  assert.equal(s.sheetCell('text', '+1 859'), `'+1 859`);
  assert.equal(s.sheetCell('money', ''), '');
});

test('sheet link: a URL or a bare id, anything else refused', () => {
  const id = '1Z_WuD19hMcRhSARzAC4vC6rfraI4AHY5uq_WL0U9A7A';
  assert.equal(s.parseSheetUrl(`https://docs.google.com/spreadsheets/d/${id}/edit#gid=0`), id);
  assert.equal(s.parseSheetUrl(id), id);
  assert.throws(() => s.parseSheetUrl('https://example.com/not-a-sheet'), /Google Sheet link/);
  assert.throws(() => s.parseSheetUrl(''), /Google Sheet link/);
});

test("quiet minutes: Tally's */15 cron minutes hold appends", () => {
  assert.equal(s.inQuiet(new Date('2026-10-05T14:02:00Z'), s.DEFAULT_QUIET), true);
  assert.equal(s.inQuiet(new Date('2026-10-05T14:16:30Z'), s.DEFAULT_QUIET), true);
  assert.equal(s.inQuiet(new Date('2026-10-05T14:07:00Z'), s.DEFAULT_QUIET), false);
  assert.equal(s.inQuiet(new Date('2026-10-05T14:59:00Z'), s.DEFAULT_QUIET), false);
  assert.equal(s.inQuiet(new Date('2026-10-05T14:59:00Z'), ''), false, 'an empty spec means no quiet window');
  assert.throws(() => s.parseQuiet('5-2'), /low to high/);
  assert.throws(() => s.parseQuiet('abc'), /Quiet minutes/);
});

test('quota backoff doubles from 60 s to an hour and honours Retry-After', () => {
  assert.equal(s.nextBackoff(0), 60);
  assert.equal(s.nextBackoff(60), 120);
  assert.equal(s.nextBackoff(2400), 3600);
  assert.equal(s.nextBackoff(3600), 3600);
  assert.equal(s.nextBackoff(0, 300), 300);
});

test('tabs are read by header name; formula columns are not mapped; the header row may sit below a title', () => {
  const rows = [
    ['Acme Roofing Roofing Books'],
    [],
    ['Company', 'Status', 'Job ID', 'Customer Name', 'Repair Price', 'GP$', 'GM%', 'Date Recieved'],
    ['CRR', 'Sold', '26-10-Ash', 'Ann Ash', '$1,000.00', '$300.00', '30%', '9/1/2026'],
    ['', '', '', '', '', '', '', ''],
    ['CRR', 'Paid', '26-11-Birch', 'Bo Birch', '2500', '', '', ''],
  ];
  const p = s.parseTab('master', rows);
  assert.equal(p.header, 2);
  assert.deepEqual(Object.keys(p.cols).sort(), ['company', 'customer_name', 'date_received', 'job_code', 'price', 'status']);
  assert.equal(p.records.length, 2, 'blank rows are skipped');
  assert.equal(p.records[0].row, 4);
  assert.equal(p.records[0].canon.price, '100000');
  assert.equal(p.records[0].canon.date_received, '2026-09-01');
  assert.equal(p.records[1].canon.price, '250000');
  assert.throws(() => s.parseTab('master', [['Company', 'Status']]), /no header row/);
});

test("appends use Tally's row rule: after the last Job ID row, skipping rows that carry a key or a name", () => {
  const rows = [
    ['Job ID', 'Customer Name', 'Status'],
    ['26-1-A', 'A', ''],
    ['26-2-B', 'B', ''],
    ['', 'Someone typed a name', ''],
    ['', '', ''],
  ];
  const p = s.parseTab('master', rows);
  assert.equal(s.nextFreeRow('master', rows, p), 5);
  assert.equal(s.nextFreeRow('master', rows, p, new Set([5])), 6, 'two appends in one drain take two rows');
});

test('line pairing: identical values first, then the same row as last time (an edit in the sheet)', () => {
  const F = ['amount', 'supplier'];
  const recs = [{ row: 5, cmp: { amount: '100', supplier: 'Acme' } }, { row: 6, cmp: { amount: '250', supplier: 'Beta' } }, { row: 9, cmp: { amount: '75', supplier: 'New' } }];
  const links = [
    { entity_id: 1, row_hint: 6, base: { amount: '100', supplier: 'Acme' } }, // moved from row 6 to row 5, unchanged
    { entity_id: 2, row_hint: 6, base: { amount: '200', supplier: 'Beta' } }, // edited in place
    { entity_id: 3, row_hint: 7, base: { amount: '10', supplier: 'Gone' } }, // row deleted in the sheet
  ];
  const m = s.matchLines(recs, links, F);
  const by = Object.fromEntries(m.pairs.map(p => [p.link.entity_id, p]));
  assert.equal(by[1].rec.row, 5); assert.equal(by[1].edited, false);
  assert.equal(by[2].rec.row, 6); assert.equal(by[2].edited, true);
  assert.deepEqual(m.freeRecs.map(r => r.row), [9]);
  assert.deepEqual(m.freeLinks.map(l => l.entity_id), [3]);
});

test('three-way merge: the side that changed a cell wins; both changed = conflict, RankHub kept', () => {
  const rec = { canon: { price: '200', status: 'Sold', address: '1 Elm', crew: 'Jose' } };
  const base = { price: '100', status: 'Needs Bid', address: '1 Elm', crew: 'Ann' };
  const app = { price: '100', status: 'Bid Submitted', address: '2 Oak', crew: 'Jose' };
  const m = s.mergeJob(rec, base, f => app[f] ?? '');
  assert.deepEqual(m.toApp, { price: '200' }, 'only the price changed in the sheet alone');
  assert.deepEqual(m.conflicts, [{ f: 'status', s: 'Sold', a: 'Bid Submitted' }]);
  assert.equal(m.appDirty, true, 'address changed in the app alone, status conflict: both need a push');
  assert.equal(m.newBase.crew, 'Jose', 'both sides made the same edit: agreed, no conflict');
  assert.equal(m.newBase.price, '200');
  const none = s.mergeJob({ canon: { price: '100' } }, { price: '100' }, () => '100');
  assert.deepEqual(none, { toApp: {}, newBase: { price: '100' }, conflicts: [], bad: [], appDirty: false });
  // An unreadable sheet cell: recorded once with the app value seen, never pulled, never pushed until the app changes it.
  const b1 = s.mergeJob({ canon: { price: '!TBD' } }, {}, () => '');
  assert.deepEqual(b1.bad, [{ f: 'price', s: '!TBD' }]);
  assert.deepEqual(b1.newBase, { price: '!TBD', '~price': '' });
  assert.equal(b1.appDirty, false);
  const b2 = s.mergeJob({ canon: { price: '!TBD' } }, b1.newBase, () => '');
  assert.deepEqual([b2.bad, b2.appDirty, b2.toApp], [[], false, {}], 'seen before: no second note');
  assert.equal(s.mergeJob({ canon: { price: '!TBD' } }, b1.newBase, () => '5000').appDirty, true, 'the app set a price: push it');
  assert.deepEqual(s.mergeJob({ canon: { price: '5000' } }, b1.newBase, () => '').toApp, { price: '5000' }, 'the sheet fixed it: pull it');
});

test('A1 helpers', () => {
  assert.equal(colLetter(0), 'A'); assert.equal(colLetter(25), 'Z'); assert.equal(colLetter(26), 'AA'); assert.equal(colLetter(51), 'AZ');
  assert.equal(quoteTab("Bob's Tab"), "'Bob''s Tab'");
});
