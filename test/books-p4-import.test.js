// test/books-p4-import.test.js — Books PR 4 Task 2: the CSV / OFX import. Preview writes nothing; commit adds each line
// once under its dedupe key; the same file twice adds zero rows (duplicate FITIDs import once); an import never posts.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { one, closePool } = await import('../src/db.js');
const accounts = await import('../src/books/bank-accounts.js');
const imp = await import('../src/books/bank-import.js');
const { makeBook, bankFor, csv, importCsv, lines, count, journalCount } = await import('./books-p4-fixture.js');

before(() => { assert.ok(ok, 'test DB unavailable'); });
beforeEach(resetTables);
after(closePool);

const STMT = csv([['2026-03-01', 'ACME ROOFING SUPPLY', '-1234.50', 'F1'], ['2026-03-02', 'CUSTOMER DEPOSIT', '2500.00', 'F2'], ['2026-03-03', 'FUEL', '(45.10)', 'F3']]);

test('preview reads only: counts, totals and per-line status, and not one row is written', async () => {
  const t = await makeBook('prev@example.com');
  const id = await bankFor(t);
  const p = await imp.previewImport(t.s, { bank_account_id: id, text: STMT }, { today: '2026-06-30' });
  assert.deepEqual(p.counts, { read: 3, new: 3, duplicate: 0, unreadable: 0, zero: 0 });
  assert.equal(p.money_in_cents, 250000);
  assert.equal(p.money_out_cents, -123450 - 4510);
  assert.deepEqual([p.first_date, p.last_date, p.format, p.bank.id], ['2026-03-01', '2026-03-03', 'csv', id]);
  assert.deepEqual(p.sample.map((r) => [r.status, r.amount_cents]), [['new', -123450], ['new', 250000], ['new', -4510]]);
  assert.equal(await count('SELECT COUNT(*) AS n FROM books_bank_lines WHERE project_id=?', [t.projectId]), 0);
  assert.equal(await count('SELECT COUNT(*) AS n FROM books_bank_imports WHERE project_id=?', [t.projectId]), 0);
});

test('commit: lines land as new with signed cents and an import row; nothing posts to the ledger', async () => {
  const t = await makeBook('commit@example.com');
  const id = await bankFor(t);
  const before = await journalCount(t.projectId);
  const r = await importCsv(t, id, STMT);
  assert.deepEqual([r.rows_new, r.rows_dup, r.rows_skipped, r.rows_auto_added], [3, 0, 0, 0]);
  const got = await lines(t.projectId);
  assert.deepEqual(got.map((l) => [new Date(l.posted_on).toISOString().slice(0, 10), Number(l.amount_cents), l.status, l.fitid, Number(l.rule_id), Number(l.journal_id)]), [['2026-03-01', -123450, 'new', 'F1', 0, 0], ['2026-03-02', 250000, 'new', 'F2', 0, 0], ['2026-03-03', -4510, 'new', 'F3', 0, 0]]);
  assert.equal(await journalCount(t.projectId), before, 'an import never posts');
  assert.equal(await count('SELECT COUNT(*) AS n FROM books_journal_lines WHERE project_id=?', [t.projectId]), 0);
  const i = await one('SELECT * FROM books_bank_imports WHERE project_id=?', [t.projectId]);
  assert.deepEqual([i.format, Number(i.rows_total), Number(i.rows_new), String(i.sha256).length, Number(i.imported_by), i.filename], ['csv', 3, 3, 64, t.userId, 'test.csv']);
  assert.equal(await accounts.linesToReview(t.s), 3);
  assert.equal((await accounts.listBankAccounts(t.s))[0].new_count, 3);
  assert.ok(await one("SELECT id FROM crm_activity WHERE project_id=? AND action='books.bank.imported'", [t.projectId]));
});

test('duplicate FITID imports once: the same file twice is refused and adds nothing; an overlapping statement adds only the new lines', async () => {
  const t = await makeBook('twice@example.com');
  const id = await bankFor(t);
  await importCsv(t, id, STMT);
  await assert.rejects(importCsv(t, id, STMT), /already imported/);
  await assert.rejects(importCsv(t, id, STMT.replace(/\n/g, '\r\n')), /already imported/, 'line endings do not make it a new file');
  assert.equal(await count('SELECT COUNT(*) AS n FROM books_bank_lines WHERE project_id=?', [t.projectId]), 3);
  assert.equal(await count('SELECT COUNT(*) AS n FROM books_bank_imports WHERE project_id=?', [t.projectId]), 1);
  const overlap = csv([['2026-03-03', 'FUEL', '-45.10', 'F3'], ['2026-03-04', 'LUNCH', '-12.00', 'F4']]);
  const p = await imp.previewImport(t.s, { bank_account_id: id, text: overlap }, { today: '2026-06-30' });
  assert.deepEqual([p.counts.new, p.counts.duplicate, p.sample[0].status], [1, 1, 'duplicate']);
  const r = await importCsv(t, id, overlap);
  assert.deepEqual([r.rows_new, r.rows_dup], [1, 1]);
  assert.equal(await count('SELECT COUNT(*) AS n FROM books_bank_lines WHERE project_id=?', [t.projectId]), 4);
  assert.equal((await imp.listImports(t.s, id)).length, 2);
});

test('no FITID: two real identical lines both import, and re-importing them in another file adds nothing', async () => {
  const t = await makeBook('coffee@example.com');
  const id = await bankFor(t);
  const two = csv([['2026-03-01', 'COFFEE', '-5.00', ''], ['2026-03-01', 'COFFEE', '-5.00', ''], ['2026-03-02', 'TEA', '-3.00', '']]);
  assert.equal((await importCsv(t, id, two)).rows_new, 3);
  const again = await importCsv(t, id, csv([['2026-03-01', 'COFFEE', '-5.00', ''], ['2026-03-01', 'COFFEE', '-5.00', ''], ['2026-03-02', 'TEA', '-3.00', ''], ['2026-03-09', 'NEW', '-1.00', '']]));
  assert.deepEqual([again.rows_new, again.rows_dup], [1, 3]);
  assert.equal(await count('SELECT COUNT(*) AS n FROM books_bank_lines WHERE project_id=?', [t.projectId]), 4);
});

test('unreadable lines refuse the commit unless skipped on purpose; future dates and a wrong format are caught', async () => {
  const t = await makeBook('bad@example.com');
  const id = await bankFor(t);
  const mixed = csv([['2026-03-01', 'OK', '-1.00', 'A'], ['2026-03-02', 'ROUNDING', '12.005', 'B'], ['2026-12-31', 'FUTURE', '5.00', 'C'], ['03/04/2026', 'ZERO', '0.00', 'D']]);
  await assert.rejects(importCsv(t, id, mixed), /2 line\(s\) could not be read/);
  assert.equal(await count('SELECT COUNT(*) AS n FROM books_bank_lines WHERE project_id=?', [t.projectId]), 0);
  const r = await importCsv(t, id, mixed, { skip_errors: '1' });
  assert.deepEqual([r.rows_new, r.rows_skipped], [1, 3]);
  await assert.rejects(importCsv(t, id, 'just some words\n'), /Amount column|Date column/);
  await assert.rejects(importCsv(t, id, 'a\u0000b'), /binary/);
  await assert.rejects(imp.previewImport(t.s, { bank_account_id: id, text: 'x'.repeat(800000) }), /larger than/);
  await assert.rejects(importCsv(t, id, csv([['2026-03-01', 'X', '0.00', 'Z']])), /Nothing to import/);
});

test('OFX imports with its FITIDs, and importing it twice adds nothing; a path in the file name is cut to its last segment', async () => {
  const t = await makeBook('ofx@example.com');
  const id = await bankFor(t);
  const ofx = '<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD<BANKTRANLIST><STMTTRN><DTPOSTED>20260302<TRNAMT>-45.10<FITID>X1<NAME>FUEL</STMTTRN><STMTTRN><DTPOSTED>20260303<TRNAMT>100.00<FITID>X2<NAME>DEP</STMTTRN></BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>';
  const r = await imp.commitImport(t.s, { bank_account_id: id, text: ofx, filename: 'C:\\bank\\..\\march.ofx' }, { today: '2026-06-30' });
  assert.equal(r.rows_new, 2);
  assert.deepEqual([(await one('SELECT filename, format FROM books_bank_imports WHERE id=?', [r.import_id])).filename, (await one('SELECT format FROM books_bank_imports WHERE id=?', [r.import_id])).format], ['march.ofx', 'ofx']);
  await assert.rejects(imp.commitImport(t.s, { bank_account_id: id, text: ofx }, { today: '2026-06-30' }), /already imported/);
  const other = ofx.replace('X2', 'X9').replace('100.00', '101.00');
  assert.equal((await imp.commitImport(t.s, { bank_account_id: id, text: other }, { today: '2026-06-30' })).rows_new, 1, 'X1 again is a duplicate, X9 is new');
  assert.equal(await journalCount(t.projectId), 0);
});

test('scope: another book cannot preview or import into this bank account; an inactive account refuses an import', async () => {
  const t = await makeBook('scope-a@example.com'); const o = await makeBook('scope-b@example.com');
  const id = await bankFor(t);
  await assert.rejects(imp.previewImport(o.s, { bank_account_id: id, text: STMT }), /not found/);
  await assert.rejects(imp.commitImport(o.s, { bank_account_id: id, text: STMT }), /not found/);
  await importCsv(t, id, STMT);
  const l = await one('SELECT workspace_id, project_id FROM books_bank_lines LIMIT 1');
  assert.deepEqual([Number(l.workspace_id), Number(l.project_id)], [t.workspaceId, t.projectId]);
  assert.equal((await imp.listImports(o.s, id)).length, 0);
  assert.equal(await accounts.linesToReview(o.s), 0);
  await accounts.updateBankAccount(t.s, { id, active: '0' });
  await assert.rejects(importCsv(t, id, csv([['2026-03-09', 'LATE', '-1.00', 'Q']])), /inactive/);
});

test('a CSV Reference column holding a type code (POS) is not a unique id: both lines land, and a later import is not swallowed', async () => {
  const t = await makeBook('posref@example.com');
  const id = await bankFor(t);
  const r = await importCsv(t, id, csv([['2026-03-03', 'COFFEE', '-5.00', 'POS'], ['2026-03-04', 'GAS', '-40.00', 'POS']]));
  assert.deepEqual([r.rows_new, r.rows_dup], [2, 0], 'the $40.00 line is not a duplicate of the $5.00 line');
  const later = csv([['2026-03-09', 'LUNCH', '-12.00', 'POS'], ['2026-03-03', 'COFFEE', '-5.00', 'POS']]);
  const p = await imp.previewImport(t.s, { bank_account_id: id, text: later }, { today: '2026-06-30' });
  assert.deepEqual(p.sample.map((x) => x.status), ['new', 'duplicate'], 'a new POS line is new; the same coffee again is still a duplicate');
  const r2 = await importCsv(t, id, later);
  assert.deepEqual([r2.rows_new, r2.rows_dup], [1, 1]);
  assert.deepEqual((await lines(t.projectId)).map((l) => Number(l.amount_cents)), [-500, -4000, -1200]);
});

test('an import with the wrong sign can be deleted and imported again with flip; an import with a reviewed line is refused until it is undone', async () => {
  const t = await makeBook('redo@example.com');
  const id = await bankFor(t, '2100', { kind: 'card' });
  const card = csv([['2026-03-03', 'HARDWARE', '125.00', 'C1'], ['2026-03-04', 'FUEL', '40.00', 'C2']]);
  const first = await importCsv(t, id, card);
  assert.deepEqual((await lines(t.projectId)).map((l) => Number(l.amount_cents)), [12500, 4000], 'charges landed as money in (no flip)');
  await assert.rejects(importCsv(t, id, card, { map_flip: '1' }), /already imported.*Delete that import/s);
  const review = await import('../src/books/bank-review.js');
  await review.excludeLine(t.s, { line_id: (await lines(t.projectId))[1].id, reason: 'wrong sign' });
  const r = await imp.deleteImport(t.s, { import_id: first.import_id });
  assert.deepEqual([r.lines_deleted], [2]);
  assert.equal(await count('SELECT COUNT(*) AS n FROM books_bank_lines WHERE project_id=?', [t.projectId]), 0);
  assert.equal(await count('SELECT COUNT(*) AS n FROM books_bank_imports WHERE project_id=?', [t.projectId]), 0);
  assert.ok(await one("SELECT id FROM crm_activity WHERE project_id=? AND action='books.bank.import_deleted'", [t.projectId]));
  const again = await importCsv(t, id, card, { map_flip: '1' });
  assert.equal(again.rows_new, 2, 'the corrected import lands every line');
  assert.deepEqual((await lines(t.projectId)).map((l) => Number(l.amount_cents)), [-12500, -4000]);
  const l1 = (await lines(t.projectId))[0];
  await review.addLine(t.s, { line_id: l1.id, account_id: await t.acct('6150') });
  await assert.rejects(imp.deleteImport(t.s, { import_id: again.import_id }), /1 line\(s\) from this import are matched or added/);
  assert.equal(await count('SELECT COUNT(*) AS n FROM books_bank_lines WHERE project_id=?', [t.projectId]), 2, 'nothing deleted');
  await review.undoLine(t.s, { line_id: l1.id });
  assert.equal((await imp.deleteImport(t.s, { import_id: again.import_id })).lines_deleted, 2);
  const o = await makeBook('redo-other@example.com');
  const third = await importCsv(t, id, card);
  await assert.rejects(imp.deleteImport(o.s, { import_id: third.import_id }), /not found/);
});
