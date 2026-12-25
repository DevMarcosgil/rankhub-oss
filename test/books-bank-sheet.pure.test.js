// test/books-bank-sheet.pure.test.js — the pure parts of the Bank Feed sheet sync (src/books/bank-sheet.js): canonical
// cells both ways, header-by-name parsing, and which Bank Review steps a sheet edit asks for. No database, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const f = await import('../src/books/bank-sheet.js');

test('a RankHub line becomes a row whose cells read back to the same canonical values', () => {
  const line = { id: 812, posted_on: '2026-09-03', amount_cents: '-4510', payee: 'SHELL  OIL 0042', memo: '=cmd', status: 'added', suggested: '6150 Fuel', category: '6150 Fuel', job: '26-10-Ash', note: 'truck', match: '' };
  const r = f.appRow(line);
  assert.deepEqual([r.line_id, r.date, r.money_in, r.money_out, r.payee, r.bank_memo, r.status, r.category, r.job], ['812', '2026-09-03', '', '4510', 'SHELL OIL 0042', '=cmd', 'added', '6150 Fuel', '26-10-Ash']);
  const cells = f.rowCells(r);
  assert.equal(cells[3], '45.10');
  assert.equal(cells[1], '9/3/2026');
  assert.equal(cells[5], "'=cmd", 'text is always typed as text');
  // What Google shows after USER_ENTERED, read back.
  assert.equal(f.sheetCanon('money_out', '45.1'), '4510');
  assert.equal(f.sheetCanon('money_out', '$45.10'), '4510');
  assert.equal(f.sheetCanon('date', '9/3/2026'), '2026-09-03');
  assert.equal(f.sheetCanon('line_id', '812'), '812');
  assert.equal(f.sheetCanon('line_id', '1,812'), '1812');
  assert.equal(f.sheetCanon('status', ' Added '), 'added');
  assert.equal(f.appRow({ ...line, amount_cents: '250000' }).money_in, '250000');
});

test('a NEW line keeps its draft Job ID and Match from the base (never a RankHub change); its Note belongs to RankHub', () => {
  const line = { id: 5, posted_on: '2026-09-01', amount_cents: '-100', payee: 'X', memo: '', status: 'new', suggested: '', category: '', job: '', note: 'from books', match: '' };
  const r = f.appRow(line, { job: '26-1-A', note: 'old', match: 'bill:4', category: '' });
  assert.deepEqual([r.job, r.match, r.note], ['26-1-A', 'bill:4', 'from books']);
  assert.equal(f.appRow(line, null).job, '');
});

test('the tab is read by header name; rows without a numeric Line ID are the owner\'s and are skipped', () => {
  const rows = [
    ['RankHub Line ID', 'Date', 'Money In', 'Money Out', 'Payee', 'Bank Memo', 'Suggested', 'Status', 'Category', 'Job ID', 'Note', 'Match', 'My column'],
    ['812', '9/3/2026', '', '45.1', 'SHELL', '', '', 'new', '', '', '', '', 'mine'],
    ['', '', '', '', 'Total', '', '', '', '', '', '', ''],
    ['813', '9/4/2026', '2,500.00', '', 'DEPOSIT', '', '', 'Excluded', '', '', 'owner draw', ''],
  ];
  const p = f.parseFeed(rows);
  assert.equal(p.header, 0);
  assert.deepEqual(p.records.map((r) => [r.row, r.id, r.cells.status]), [[2, '812', 'new'], [4, '813', 'excluded']]);
  assert.equal(p.records[1].cells.money_in, '250000');
  const moved = f.parseFeed([['Status', 'Payee', 'RankHub Line ID', 'Date', 'Money In', 'Money Out', 'Bank Memo', 'Suggested', 'Category', 'Job ID', 'Note', 'Match'], ['added', 'X', '9', '9/1/2026', '', '1', '', '', '6150', '', '', '']]);
  assert.equal(moved.cols.line_id, 2, 'moved columns are found by name');
  assert.equal(moved.records[0].cells.category, '6150');
  assert.equal(f.parseFeed([['nothing here']]).header, -1);
});

test('a sheet edit maps onto the Bank Review buttons; a draft on a NEW line applies nothing', () => {
  const base = { status: 'new', category: '', job: '', note: '', match: '' };
  assert.deepEqual(f.planEdit('new', { ...base, category: '6150 Fuel' }, base), [{ op: 'add' }], 'a Category typed on a new line adds it');
  assert.deepEqual(f.planEdit('new', { ...base, status: 'added', category: '6150 Fuel' }, base), [{ op: 'add' }]);
  assert.deepEqual(f.planEdit('new', { ...base, status: 'excluded', note: 'dup' }, base), [{ op: 'exclude' }]);
  assert.deepEqual(f.planEdit('new', { ...base, status: 'matched', match: 'bill:4' }, base), [{ op: 'match' }]);
  assert.deepEqual(f.planEdit('new', { ...base, note: 'ask Russ' }, base), [{ op: 'note' }], 'a note on a new line is saved on the line');
  assert.deepEqual(f.planEdit('new', { ...base, job: '26-1-A' }, base), [], 'a Job ID alone is a draft');
  assert.deepEqual(f.planEdit('new', { ...base, status: '' }, base), [], 'a cleared Status means no change');
  const added = { status: 'added', category: '6150 Fuel', job: '', note: 'x', match: '' };
  assert.deepEqual(f.planEdit('added', { ...added, status: 'new' }, added), [{ op: 'undo' }]);
  assert.deepEqual(f.planEdit('added', { ...added, category: '5000 Job Materials' }, added), [{ op: 'undo' }, { op: 'add' }], 're-categorise = undo then add');
  assert.deepEqual(f.planEdit('added', { ...added, status: 'excluded' }, added), [{ op: 'undo' }, { op: 'exclude' }]);
  assert.deepEqual(f.planEdit('added', added, added), []);
  assert.match(f.planEdit('new', { ...base, status: 'paid' }, base).error, /not one of/);
});

test('columns: the review cells are the only editable ones; the default tab title names the bank', () => {
  assert.deepEqual(f.EDITABLE, ['status', 'category', 'job', 'note', 'match']);
  assert.deepEqual(f.READONLY, ['line_id', 'date', 'money_in', 'money_out', 'payee', 'bank_memo', 'suggested']);
  assert.equal(f.defaultTitle({ name: 'Chase', last4: '9223' }), 'Bank Feed – Chase ...9223');
});
