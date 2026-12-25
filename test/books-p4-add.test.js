// test/books-p4-add.test.js — Books PR 4 Task 5: Add (a balanced [both] entry through the ledger, once), Undo (reverses
// what the click created, or only unlinks), and auto_add: 0 posts nothing (the spec's test line), 1 posts at import,
// owner-only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createContactTx } = await import('../src/crm/store.js');
const pay = await import('../src/crm/payments.js');
const review = await import('../src/books/bank-review.js');
const rules = await import('../src/books/bank-rules.js');
const { makeBook, bankFor, csv, importCsv, lines, count, journalCount, lineId, net, balanced } = await import('./books-p4-fixture.js');

before(() => { assert.ok(ok, 'test DB unavailable'); });
beforeEach(resetTables);
after(closePool);

const queue = async (t, bank, status = 'new') => (await review.reviewQueue(t.s, { bank_account_id: bank, status })).rows;
const linesOf = (jid) => q('SELECT a.number, l.debit_cents, l.credit_cents, l.basis FROM books_journal_lines l JOIN books_accounts a ON a.id=l.account_id WHERE l.journal_id=? ORDER BY l.id', [jid]);

test('Add posts the line as a balanced entry: money out Dr the account Cr the bank, money in the reverse; once only', async () => {
  const t = await makeBook('a-add@example.com');
  const bank = await bankFor(t);
  await importCsv(t, bank, csv([['2026-03-04', 'SHELL', '-45.10', 'A1'], ['2026-03-05', 'REFUND', '12.00', 'A2']]));
  const a1 = await lineId(t, 'A1');
  const r = await review.addLine(t.s, { line_id: a1, account_id: await t.acct('6150') });
  assert.equal(r.status, 'added');
  assert.deepEqual((await linesOf(r.journal_id)).map((x) => [x.number, Number(x.debit_cents), Number(x.credit_cents), x.basis]), [['6150', 4510, 0, 'both'], ['1000', 0, 4510, 'both']]);
  const j = await one('SELECT source_kind, source_id, entry_date, memo FROM books_journal WHERE id=?', [r.journal_id]);
  // the fixture's Reference column lands in memo and fitid, so the default memo is "payee - memo"
  assert.deepEqual([j.source_kind, Number(j.source_id), new Date(j.entry_date).toISOString().slice(0, 10), j.memo], ['bank', a1, '2026-03-04', 'SHELL - A1']);
  const before = await journalCount(t.projectId);
  await assert.rejects(review.addLine(t.s, { line_id: a1, account_id: await t.acct('6150') }), /already added/);
  assert.equal(await journalCount(t.projectId), before, 'a second click posts nothing');
  const r2 = await review.addLine(t.s, { line_id: await lineId(t, 'A2'), account_id: await t.acct('4100'), memo: 'Refund from vendor' });
  assert.deepEqual((await linesOf(r2.journal_id)).map((x) => [x.number, Number(x.debit_cents), Number(x.credit_cents)]), [['1000', 1200, 0], ['4100', 0, 1200]]);
  assert.equal(await net(t.projectId, '1000'), -4510 + 1200);
  assert.equal((await one('SELECT memo FROM books_journal WHERE id=?', [r2.journal_id])).memo, 'Refund from vendor');
  assert.equal(await count('SELECT COUNT(*) AS n FROM books_bank_matches WHERE project_id=?', [t.projectId]), 2);
  assert.deepEqual((await queue(t, bank, 'added')).map((x) => [x.status, x.match_kind, x.journal_id]), [['added', 'add', r.journal_id], ['added', 'add', r2.journal_id]]);
  assert.ok(await one("SELECT id FROM crm_activity WHERE project_id=? AND action='books.bank.added'", [t.projectId]));
  await balanced(t.projectId);
});

test('Add refuses the bank account itself, A/R, A/P, Undeposited Funds, inactive and other books\' accounts, and a closed period without a reason', async () => {
  const t = await makeBook('a-add-bad@example.com'); const o = await makeBook('a-add-bad-o@example.com');
  const bank = await bankFor(t);
  await importCsv(t, bank, csv([['2026-03-04', 'SHELL', '-45.10', 'A1']]));
  const id = await lineId(t, 'A1');
  for (const [num, re] of [['1000', /not the bank account itself/], ['1100', /settled by Match/], ['2000', /settled by Match/], ['1050', /settled by Match/]]) await assert.rejects(review.addLine(t.s, { line_id: id, account_id: await t.acct(num) }), re, num);
  await assert.rejects(review.addLine(t.s, { line_id: id, account_id: await o.acct('6150') }), /not in this book/);
  await assert.rejects(review.addLine(t.s, { line_id: id, account_id: await t.acct('6150'), job_id: 424242 }), /not in this book/);
  await assert.rejects(review.addLine(t.s, { line_id: id, account_id: await t.acct('6150'), contact_id: 424242 }), /not in this book/);
  await q('UPDATE books_accounts SET active=0 WHERE id=?', [await t.acct('6150')]);
  await assert.rejects(review.addLine(t.s, { line_id: id, account_id: await t.acct('6150') }), /inactive/);
  await q('UPDATE books_accounts SET active=1 WHERE id=?', [await t.acct('6150')]);
  await q("UPDATE books_settings SET closing_date='2026-03-31' WHERE project_id=?", [t.projectId]);
  await assert.rejects(review.addLine(t.s, { line_id: id, account_id: await t.acct('6150') }), /closed through 2026-03-31/);
  await assert.rejects(review.addLine(t.s, { line_id: id, account_id: await t.acct('6150'), override_reason: 'late' }), /closed through/, 'without books.close the reason is ignored');
  const okr = await review.addLine(t.s, { line_id: id, account_id: await t.acct('6150'), override_reason: 'owner approved' }, { mayOverride: true });
  assert.equal(okr.status, 'added');
  assert.ok(await one('SELECT id FROM books_close_overrides WHERE project_id=?', [t.projectId]));
  assert.equal(await count("SELECT COUNT(*) AS n FROM books_journal WHERE project_id=? AND source_kind='bank'", [t.projectId]), 1, 'every refused attempt left nothing');
});

test('Add with the ledger not started is refused: a bank line cannot post into a book that is not live', async () => {
  const t = await makeBook('a-notlive@example.com', { live: false });
  const bank = await bankFor(t);
  await importCsv(t, bank, csv([['2026-03-04', 'SHELL', '-45.10', 'A1']]));
  await assert.rejects(review.addLine(t.s, { line_id: await lineId(t, 'A1'), account_id: await t.acct('6150') }), /Start the ledger first/);
  assert.equal(await journalCount(t.projectId), 0);
});

test('Undo of an Add reverses its entry (the books net to zero) and the line can be added again as the next version', async () => {
  const t = await makeBook('a-undo-add@example.com');
  const bank = await bankFor(t);
  await importCsv(t, bank, csv([['2026-03-04', 'SHELL', '-45.10', 'A1']]));
  const id = await lineId(t, 'A1');
  const added = await review.addLine(t.s, { line_id: id, account_id: await t.acct('6150') });
  await assert.rejects(review.undoLine(t.s, { line_id: id + 999 }), /not found/);
  await review.undoLine(t.s, { line_id: id });
  assert.equal((await lines(t.projectId))[0].status, 'new');
  assert.equal(await net(t.projectId, '1000'), 0);
  assert.equal(await net(t.projectId, '6150'), 0);
  assert.equal(Number((await one('SELECT locked FROM books_journal WHERE id=?', [added.journal_id])).locked), 1, 'the entry is reversed, never deleted');
  assert.equal(await count('SELECT COUNT(*) AS n FROM books_bank_matches WHERE project_id=?', [t.projectId]), 0);
  await assert.rejects(review.undoLine(t.s, { line_id: id }), /not reviewed yet/);
  const again = await review.addLine(t.s, { line_id: id, account_id: await t.acct('6050') });
  assert.equal(again.status, 'added');
  assert.equal(await net(t.projectId, '6050'), 4510);
  assert.equal(await count("SELECT COUNT(*) AS n FROM books_journal WHERE project_id=? AND source_kind='bank' AND reversal_of_id=0", [t.projectId]), 2, 'the second add is the next source_seq of the same line');
  assert.ok(await one("SELECT id FROM crm_activity WHERE project_id=? AND action='books.bank.undone'", [t.projectId]));
  await balanced(t.projectId);
});

test('Undo of an Exclude returns it to New; Undo of a transfer reverses the one entry and frees both lines; Undo of a deposit match only unlinks', async () => {
  const t = await makeBook('a-undo@example.com');
  const chk = await bankFor(t, '1000'); const sav = await bankFor(t, '1010');
  await importCsv(t, chk, csv([['2026-03-04', 'TO SAVINGS', '-200.00', 'T1'], ['2026-03-04', 'PERSONAL', '-5.00', 'X1']]));
  await importCsv(t, sav, csv([['2026-03-05', 'FROM CHECKING', '200.00', 'T2']]));
  await review.excludeLine(t.s, { line_id: await lineId(t, 'X1'), reason: 'personal' });
  await review.undoLine(t.s, { line_id: await lineId(t, 'X1') });
  assert.equal((await lines(t.projectId, "fitid='X1'"))[0].status, 'new');
  await review.matchLine(t.s, { line_id: await lineId(t, 'T1'), candidate: `transfer:${await lineId(t, 'T2')}` });
  await review.undoLine(t.s, { line_id: await lineId(t, 'T2') });
  assert.deepEqual((await lines(t.projectId, "fitid IN ('T1','T2')")).map((l) => l.status), ['new', 'new']);
  assert.equal(await net(t.projectId, '1000'), 0); assert.equal(await net(t.projectId, '1010'), 0);
  const contact = await createContactTx(t.s, { name: 'Ann', email: `ann-${t.projectId}@example.com` });
  const d = await pay.createDocument(t.s, { kind: 'invoice', contact_id: contact.id, due_date: '2099-12-31' });
  await pay.addLine(t.s, { document_id: d.id, description: 'Repair', quantity: '1', unit_price: '100.00', taxable: '0' });
  await pay.finalize(t.s, { document_id: d.id });
  await pay.recordPayment(t.s, { document_id: d.id, amount: '100.00', method: 'check', received_on: '2026-03-01', request_key: randomUUID() });
  await importCsv(t, chk, csv([['2026-03-06', 'DEP', '100.00', 'D1']]));
  const dep = (await queue(t, chk)).find((r) => r.payee === 'DEP');
  await review.matchLine(t.s, { line_id: dep.id, candidate: dep.candidates[0].key });
  await review.undoLine(t.s, { line_id: await lineId(t, 'D1') });
  assert.equal(await net(t.projectId, '1000'), 10000, 'the deposit itself stays');
  assert.deepEqual((await queue(t, chk)).find((r) => r.payee === 'DEP').candidates.map((c) => c.kind), ['ledger'], 'and is now proposed as an existing entry');
  await balanced(t.projectId);
});

test('auto_add=0 posts nothing; auto_add=1 (owner) adds the matching line at import through the ledger; a refused post leaves the line new', async () => {
  const t = await makeBook('a-auto@example.com');
  const bank = await bankFor(t);
  const off = (await rules.saveRule(t.s, { name: 'Fuel', contains: 'shell', direction: 'out', account_id: await t.acct('6150'), priority: 10 })).id;
  await importCsv(t, bank, csv([['2026-03-04', 'SHELL OIL', '-45.10', 'Z1']]));
  assert.deepEqual((await lines(t.projectId)).map((l) => [l.status, Number(l.rule_id)]), [['new', off]], 'auto_add=0: suggested, not posted');
  assert.equal(await journalCount(t.projectId), 0);
  await rules.saveRule(t.s, { id: off, name: 'Fuel', contains: 'shell', direction: 'out', account_id: await t.acct('6150'), priority: 10, auto_add: '1' }, { mayAutoAdd: true });
  const r = await importCsv(t, bank, csv([['2026-03-05', 'SHELL OIL', '-30.00', 'Z2'], ['2026-03-05', 'LOWES', '-9.00', 'Z3']]));
  assert.deepEqual([r.rows_new, r.rows_auto_added], [2, 1]);
  const z2 = (await lines(t.projectId, "fitid='Z2'"))[0];
  assert.deepEqual([z2.status, z2.match_kind, Number(z2.rule_id)], ['added', 'rule', off]);
  assert.deepEqual((await linesOf(z2.journal_id)).map((x) => [x.number, Number(x.debit_cents), Number(x.credit_cents)]), [['6150', 3000, 0], ['1000', 0, 3000]]);
  assert.equal((await lines(t.projectId, "fitid='Z3'"))[0].status, 'new', 'no rule, no post');
  assert.equal(await journalCount(t.projectId), 1);
  await q("UPDATE books_settings SET closing_date='2026-03-31' WHERE project_id=?", [t.projectId]);
  const r2 = await importCsv(t, bank, csv([['2026-03-06', 'SHELL OIL', '-31.00', 'Z4']]));
  assert.deepEqual([r2.rows_new, r2.rows_auto_added], [1, 0], 'the closed period refuses the post; the import still lands');
  assert.deepEqual([(await lines(t.projectId, "fitid='Z4'"))[0].status, Number((await lines(t.projectId, "fitid='Z4'"))[0].rule_id)], ['new', off]);
  // Z2 is dated inside the closed period: its reversal needs books.close AND a reason, like every closed-period post
  await assert.rejects(review.undoLine(t.s, { line_id: await lineId(t, 'Z2') }, { mayOverride: true }), /closed through 2026-03-31/);
  await review.undoLine(t.s, { line_id: await lineId(t, 'Z2'), override_reason: 'rule misfired' }, { mayOverride: true });
  assert.equal((await lines(t.projectId, "fitid='Z2'"))[0].status, 'new', 'an auto-added line undoes like an Add');
  await balanced(t.projectId);
});

test('scope: another book cannot add or undo this book\'s bank lines', async () => {
  const t = await makeBook('a-scope-a@example.com'); const o = await makeBook('a-scope-b@example.com');
  const bank = await bankFor(t);
  await importCsv(t, bank, csv([['2026-03-04', 'SHELL', '-45.10', 'A1']]));
  const id = await lineId(t, 'A1');
  await assert.rejects(review.addLine(o.s, { line_id: id, account_id: await o.acct('6150') }), /Bank line not found/);
  await assert.rejects(review.undoLine(o.s, { line_id: id }), /Bank line not found/);
  assert.equal((await lines(t.projectId))[0].status, 'new');
});
