// test/books-p4-match.test.js — Books PR 4 Task 4: the review queue. Candidates within 5 days (one / several / none),
// Match (ledger, deposit, bill, expense, transfer) and Exclude. Every posting is a balanced entry through the ledger;
// nothing happens without the call; another book's lines are unreachable.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { tx, createContactTx } = await import('../src/crm/store.js');
const pay = await import('../src/crm/payments.js');
const fstore = await import('../src/field/store.js');
const deposits = await import('../src/books/deposits.js');
const review = await import('../src/books/bank-review.js');
const { makeBook, bankFor, csv, importCsv, lines, count, journalCount, lineId, manual, net, balanced } = await import('./books-p4-fixture.js');

before(() => { assert.ok(ok, 'test DB unavailable'); });
beforeEach(resetTables);
after(closePool);

let n = 0;
// An issued invoice paid in full by check on `on`: the payment sits in 1050 Undeposited Funds (hooks.paymentRecorded).
async function payment(t, amount, on) {
  const contact = await createContactTx(t.s, { name: `Ann ${++n}`, email: `ann${n}-${t.projectId}@example.com` });
  const d = await pay.createDocument(t.s, { kind: 'invoice', contact_id: contact.id, due_date: '2099-12-31' });
  await pay.addLine(t.s, { document_id: d.id, description: 'Repair', quantity: '1', unit_price: amount, taxable: '0' });
  await pay.finalize(t.s, { document_id: d.id });
  await pay.recordPayment(t.s, { document_id: d.id, amount, method: 'check', received_on: on, request_key: randomUUID() });
}
const queue = async (t, bank, status = 'new') => (await review.reviewQueue(t.s, { bank_account_id: bank, status })).rows;

test('matcher one / several / none: an open ledger line on this bank account for the same amount within 5 days', async () => {
  const t = await makeBook('m-ledger@example.com');
  const bank = await bankFor(t);
  const jid = await manual(t, '2026-03-02', 'Owner put money in', '1000', '3100', 50000);
  const jid2 = await manual(t, '2026-03-06', 'Owner again', '1000', '3100', 50000);
  await manual(t, '2026-02-01', 'Too old', '1000', '3100', 50000);
  await importCsv(t, bank, csv([['2026-03-04', 'TRANSFER IN', '500.00', 'L1'], ['2026-03-04', 'OTHER', '501.00', 'L2']]));
  const rows = await queue(t, bank);
  const cands = rows.find((r) => r.amount_cents === 50000).candidates;
  assert.deepEqual(cands.map((c) => [c.kind, c.journal_id]).sort((a, b) => a[1] - b[1]), [['ledger', jid], ['ledger', jid2]], 'several: both entries inside the 5-day window, the February one not');
  assert.deepEqual(rows.find((r) => r.amount_cents === 50100).candidates, [], 'none');
  const before = await journalCount(t.projectId);
  const pick = cands.find((c) => c.journal_id === jid);
  const r = await review.matchLine(t.s, { line_id: await lineId(t, 'L1'), candidate: pick.key });
  assert.deepEqual([r.status, r.match_kind, r.journal_id], ['matched', 'ledger', jid]);
  assert.equal(await journalCount(t.projectId), before, 'matching an existing entry posts nothing');
  assert.equal(await count('SELECT COUNT(*) AS n FROM books_bank_matches WHERE project_id=?', [t.projectId]), 1);
  assert.ok(await one("SELECT id FROM crm_activity WHERE project_id=? AND action='books.bank.matched'", [t.projectId]));
  await importCsv(t, bank, csv([['2026-03-05', 'AGAIN', '500.00', 'L3']]));
  const again = (await queue(t, bank)).find((x) => x.payee === 'AGAIN').candidates;
  assert.deepEqual(again.map((c) => c.journal_id), [jid2], 'one: a matched ledger line is no longer proposed');
  await assert.rejects(review.matchLine(t.s, { line_id: await lineId(t, 'L3'), candidate: pick.key }), /already matched|not an open line/);
  assert.equal((await review.reviewQueue(t.s, { bank_account_id: bank, status: 'matched' })).rows.length, 1);
  assert.deepEqual((await review.reviewQueue(t.s, { bank_account_id: bank, status: 'all' })).counts, { new: 2, matched: 1 });
});

test('ledger match refuses a wrong total, another account\'s line, a line more than 60 days away and a reviewed bank line', async () => {
  const t = await makeBook('m-ledger-bad@example.com');
  const bank = await bankFor(t);
  const sav = await manual(t, '2026-03-02', 'Savings only', '1010', '3100', 50000);
  const chk = await manual(t, '2026-03-02', 'Checking', '1000', '3100', 40000);
  const far = await manual(t, '2025-12-01', 'Far', '1000', '3100', 50000);
  await importCsv(t, bank, csv([['2026-03-03', 'IN', '500.00', 'B1']]));
  const lid = await lineId(t, 'B1');
  const jl = async (jid, acct) => Number((await one('SELECT l.id FROM books_journal_lines l JOIN books_accounts a ON a.id=l.account_id WHERE l.journal_id=? AND a.number=?', [jid, acct])).id);
  await assert.rejects(review.matchLine(t.s, { line_id: lid, candidate: `ledger:${await jl(chk, '1000')}` }), /total \$400\.00, the bank line is \$500\.00/);
  await assert.rejects(review.matchLine(t.s, { line_id: lid, candidate: `ledger:${await jl(sav, '1010')}` }), /not an open line of this bank account/);
  await assert.rejects(review.matchLine(t.s, { line_id: lid, candidate: `ledger:${await jl(far, '1000')}` }), /more than 60 days/);
  await assert.rejects(review.matchLine(t.s, { line_id: lid, candidate: 'nonsense' }), /Pick one of the proposed/);
  await review.excludeLine(t.s, { line_id: lid, reason: 'dup' });
  await assert.rejects(review.matchLine(t.s, { line_id: lid, candidate: `ledger:${await jl(chk, '1000')}` }), /already excluded/);
  assert.equal(await count('SELECT COUNT(*) AS n FROM books_bank_matches WHERE project_id=?', [t.projectId]), 0);
});

test('deposit match: payments in Undeposited Funds that add up to the line are deposited with the existing deposit code and linked', async () => {
  const t = await makeBook('m-deposit@example.com');
  const bank = await bankFor(t);
  await payment(t, '100.00', '2026-03-01'); await payment(t, '250.00', '2026-03-02'); await payment(t, '77.00', '2026-03-02');
  await importCsv(t, bank, csv([['2026-03-03', 'MOBILE DEPOSIT', '350.00', 'D1'], ['2026-03-03', 'NO SUCH', '999.00', 'D2']]));
  const rows = await queue(t, bank);
  const cand = rows.find((r) => r.amount_cents === 35000).candidates;
  assert.deepEqual(cand.map((c) => c.kind), ['deposit']);
  assert.equal(rows.find((r) => r.amount_cents === 99900).candidates.length, 0);
  assert.equal((await deposits.undeposited(t.s)).length, 3);
  const r = await review.matchLine(t.s, { line_id: await lineId(t, 'D1'), candidate: cand[0].key });
  assert.equal(r.match_kind, 'deposit');
  const dep = await one("SELECT * FROM books_journal WHERE project_id=? AND source_kind='deposit' AND reversal_of_id=0", [t.projectId]);
  assert.equal(new Date(dep.entry_date).toISOString().slice(0, 10), '2026-03-03', 'the deposit is dated on the bank line');
  assert.equal(await net(t.projectId, '1000'), 35000, 'the bank account carries the deposit');
  assert.equal(await net(t.projectId, '1050'), 7700, 'only the $77.00 payment is left in Undeposited Funds');
  assert.equal(await count('SELECT COUNT(*) AS n FROM books_deposit_lines WHERE project_id=?', [t.projectId]), 2);
  assert.equal((await deposits.undeposited(t.s)).length, 1);
  assert.equal(Number((await one('SELECT journal_id FROM books_bank_lines WHERE id=?', [await lineId(t, 'D1')])).journal_id), Number(dep.id));
  await balanced(t.projectId);
});

test('deposit match that does not total the line rolls back: no deposit, no deposit line, no link, the line stays new', async () => {
  const t = await makeBook('m-deposit-bad@example.com');
  const bank = await bankFor(t);
  await payment(t, '100.00', '2026-03-01');
  await importCsv(t, bank, csv([['2026-03-03', 'DEP', '90.00', 'D1']]));
  await assert.rejects(review.matchLine(t.s, { line_id: await lineId(t, 'D1'), candidate: `deposit:${(await deposits.undeposited(t.s))[0].key}` }), /total \$100\.00, the bank line is \$90\.00/);
  assert.equal(await count("SELECT COUNT(*) AS n FROM books_journal WHERE project_id=? AND source_kind='deposit'", [t.projectId]), 0);
  assert.equal(await count('SELECT COUNT(*) AS n FROM books_deposit_lines WHERE project_id=?', [t.projectId]), 0);
  assert.equal((await lines(t.projectId))[0].status, 'new');
  await assert.rejects(review.matchLine(t.s, { line_id: await lineId(t, 'D1'), candidate: 'deposit:payment:999999' }), /not in Undeposited Funds/);
  // deposited meanwhile by someone else: the same key is no longer open
  await deposits.recordDeposit(t.s, { deposit_date: '2026-03-01', items: (await deposits.undeposited(t.s)).map((i) => i.key) });
  await importCsv(t, bank, csv([['2026-03-04', 'DEP', '100.00', 'D3']]));
  await assert.rejects(review.matchLine(t.s, { line_id: await lineId(t, 'D3'), candidate: 'deposit:payment:' + (await one('SELECT id FROM crm_manual_payments WHERE project_id=?', [t.projectId])).id }), /already deposited/);
  assert.equal((await lines(t.projectId, "fitid='D3'"))[0].status, 'new');
});

test('bill match: an unpaid job bill for exactly the amount is paid from this bank account and linked; a pending bill is not offered', async () => {
  const t = await makeBook('m-bill@example.com');
  const bank = await bankFor(t);
  const job = await fstore.createJobTx(t.s, { customer_name: 'Ann Lee' });
  const bill = await fstore.addAp(t.s, { job_id: job.id, supplier: 'Fake Supply', amount: '60.00', invoice_date: '2026-03-01', invoice_no: 'B-1' });
  const hold = await fstore.addAp(t.s, { job_id: job.id, supplier: 'Held Supply', amount: '60.00', invoice_date: '2026-03-01', invoice_no: 'B-2' });
  await q("UPDATE field_ap SET approval='pending' WHERE id=?", [hold.id]);
  await importCsv(t, bank, csv([['2026-03-05', 'FAKE SUPPLY CHECK', '-60.00', 'P1']]));
  const cands = (await queue(t, bank))[0].candidates;
  assert.deepEqual(cands.map((c) => [c.kind, c.key]), [['bill', `bill:${bill.id}`]]);
  const r = await review.matchLine(t.s, { line_id: await lineId(t, 'P1'), candidate: cands[0].key });
  assert.deepEqual([r.status, r.match_kind], ['matched', 'bill']);
  const ap = await one('SELECT paid_at, paid_cents, paid_bank_account_id, paid_method FROM field_ap WHERE id=?', [bill.id]);
  assert.deepEqual([new Date(ap.paid_at).toISOString().slice(0, 10), Number(ap.paid_cents), Number(ap.paid_bank_account_id), ap.paid_method], ['2026-03-05', 6000, await t.acct('1000'), 'bank']);
  assert.equal(await net(t.projectId, '1000'), -6000);
  // Both $60.00 bills were entered (Cr A/P 6000 each on the accrual basis; approval does not stop billEntered); paying
  // the first one (Dr A/P 6000) leaves exactly the held bill open.
  assert.equal(await net(t.projectId, '2000', 'accrual'), -6000, 'the paid bill clears its A/P; only the held $60.00 bill stays open on the accrual basis');
  const live = await one("SELECT id FROM books_journal WHERE project_id=? AND source_kind='bill_payment' AND source_id=? AND reversal_of_id=0 AND locked=0", [t.projectId, bill.id]);
  assert.equal(Number((await one('SELECT journal_id FROM books_bank_lines WHERE project_id=?', [t.projectId])).journal_id), Number(live.id));
  assert.ok(await one("SELECT id FROM field_log WHERE project_id=? AND said LIKE '%from bank import%'", [t.projectId]));
  await balanced(t.projectId);
  await importCsv(t, bank, csv([['2026-03-06', 'HELD', '-60.00', 'P2']]));
  await assert.rejects(review.matchLine(t.s, { line_id: await lineId(t, 'P2'), candidate: `bill:${hold.id}` }), /waiting for approval/);
  await assert.rejects(review.matchLine(t.s, { line_id: await lineId(t, 'P2'), candidate: `bill:${bill.id}` }), /already paid/);
});

test('company expense match: the unpaid expense becomes paid from the bank and its entry is restated', async () => {
  const t = await makeBook('m-exp@example.com');
  const bank = await bankFor(t);
  const exp = await tx((db) => fstore.insertCompanyExpense(db, t.s, { supplier: 'Office Co', amount: '25.00', invoice_date: '2026-03-01' }));
  assert.equal(await net(t.projectId, '2000', 'accrual'), -2500, 'unpaid: Cr A/P on the accrual basis');
  await importCsv(t, bank, csv([['2026-03-04', 'OFFICE CO', '-25.00', 'E1']]));
  const cands = (await queue(t, bank))[0].candidates;
  assert.deepEqual(cands.map((c) => c.kind), ['expense']);
  await review.matchLine(t.s, { line_id: await lineId(t, 'E1'), candidate: cands[0].key });
  const row = await one('SELECT paid_at, paid_cents, paid_bank_account_id FROM field_company_expenses WHERE id=?', [exp.id]);
  assert.deepEqual([new Date(row.paid_at).toISOString().slice(0, 10), Number(row.paid_cents), Number(row.paid_bank_account_id)], ['2026-03-04', 2500, await t.acct('1000')]);
  assert.equal(await net(t.projectId, '1000'), -2500);
  assert.equal(await net(t.projectId, '2000', 'accrual'), 0, 'the accrual A/P entry was reversed, not left behind');
  assert.equal(await net(t.projectId, '6999'), 2500, 'the expense sits on the default expense account on both bases');
  await balanced(t.projectId);
});

test('transfer: opposite amounts on two bank accounts within 5 days post ONE transfer entry and link both lines', async () => {
  const t = await makeBook('m-transfer@example.com');
  const chk = await bankFor(t, '1000'); const sav = await bankFor(t, '1010');
  await importCsv(t, chk, csv([['2026-03-04', 'TO SAVINGS', '-200.00', 'T1']]));
  await importCsv(t, sav, csv([['2026-03-05', 'FROM CHECKING', '200.00', 'T2'], ['2026-03-30', 'FAR AWAY', '200.00', 'T3']]));
  const out = (await queue(t, chk))[0];
  assert.deepEqual(out.candidates.map((c) => c.kind), ['transfer']);
  assert.equal(out.candidates[0].key, `transfer:${await lineId(t, 'T2')}`);
  const before = await journalCount(t.projectId);
  await review.matchLine(t.s, { line_id: out.id, candidate: out.candidates[0].key });
  assert.equal(await journalCount(t.projectId), before + 1, 'one entry for the pair');
  assert.deepEqual((await lines(t.projectId, "fitid IN ('T1','T2')")).map((l) => [l.status, l.match_kind]), [['matched', 'transfer'], ['matched', 'transfer']]);
  assert.equal(await net(t.projectId, '1000'), -20000); assert.equal(await net(t.projectId, '1010'), 20000);
  const j = await one("SELECT * FROM books_journal WHERE project_id=? AND source_kind='transfer'", [t.projectId]);
  assert.deepEqual([Number(j.source_id), new Date(j.entry_date).toISOString().slice(0, 10)], [await lineId(t, 'T1'), '2026-03-05'], 'keyed on the outflow line, dated on the later of the two');
  await assert.rejects(review.matchLine(t.s, { line_id: await lineId(t, 'T3'), candidate: `transfer:${out.id}` }), /already matched|not the same amount|more than 5 days/);
  await balanced(t.projectId);
});

test('Exclude posts nothing, needs no reason, and the line leaves the queue', async () => {
  const t = await makeBook('m-exclude@example.com');
  const bank = await bankFor(t);
  await importCsv(t, bank, csv([['2026-03-04', 'PERSONAL', '-45.10', 'X1']]));
  const id = await lineId(t, 'X1');
  await review.excludeLine(t.s, { line_id: id, reason: 'personal' });
  const l = (await lines(t.projectId))[0];
  assert.deepEqual([l.status, l.note, Number(l.reviewed_by)], ['excluded', 'personal', t.userId]);
  assert.equal(await journalCount(t.projectId), 0);
  assert.equal((await queue(t, bank)).length, 0);
  await assert.rejects(review.excludeLine(t.s, { line_id: id }), /already excluded/);
});

test('scope: another book cannot match, exclude or even see this book\'s bank lines', async () => {
  const t = await makeBook('m-scope-a@example.com'); const o = await makeBook('m-scope-b@example.com');
  const bank = await bankFor(t);
  await bankFor(o);
  await importCsv(t, bank, csv([['2026-03-04', 'SHELL', '-45.10', 'A1']]));
  const id = await lineId(t, 'A1');
  await assert.rejects(review.excludeLine(o.s, { line_id: id }), /Bank line not found/);
  await assert.rejects(review.matchLine(o.s, { line_id: id, candidate: 'ledger:1' }), /Bank line not found/);
  await assert.rejects(review.reviewQueue(o.s, { bank_account_id: bank }), /not found/);
  assert.equal((await lines(t.projectId))[0].status, 'new');
});

test('a matched entry reversed elsewhere frees its bank line: undoing the deposit, or marking the bill unpaid, puts the line back in New', async () => {
  const t = await makeBook('m-freed@example.com');
  const bank = await bankFor(t);
  await payment(t, '250.00', '2026-03-01');
  const job = await fstore.createJobTx(t.s, { customer_name: 'Ann Lee' });
  const bill = await fstore.addAp(t.s, { job_id: job.id, supplier: 'Fake Supply', amount: '300.00', invoice_date: '2026-03-01', invoice_no: 'B-9' });
  await importCsv(t, bank, csv([['2026-03-03', 'MOBILE DEPOSIT', '250.00', 'D1'], ['2026-03-05', 'FAKE SUPPLY', '-300.00', 'P1']]));
  const rows = await queue(t, bank);
  await review.matchLine(t.s, { line_id: await lineId(t, 'D1'), candidate: rows.find((r) => r.amount_cents === 25000).candidates[0].key });
  await review.matchLine(t.s, { line_id: await lineId(t, 'P1'), candidate: `bill:${bill.id}` });
  assert.equal(await count('SELECT COUNT(*) AS n FROM books_bank_matches WHERE project_id=?', [t.projectId]), 2);

  const dep = await one("SELECT id FROM books_journal WHERE project_id=? AND source_kind='deposit' AND reversal_of_id=0", [t.projectId]);
  await deposits.undoDeposit(t.s, { journal_id: dep.id });
  let d1 = (await lines(t.projectId, "fitid='D1'"))[0];
  assert.deepEqual([d1.status, d1.match_kind, Number(d1.journal_id)], ['new', '', 0], 'the deposit line is back in New');
  assert.match(d1.note, new RegExp(`#${dep.id} was reversed`));
  assert.equal(await count('SELECT COUNT(*) AS n FROM books_bank_matches WHERE project_id=? AND bank_line_id=?', [t.projectId, d1.id]), 0);
  const again = (await queue(t, bank)).find((r) => r.id === Number(d1.id));
  assert.deepEqual(again.candidates.map((c) => c.kind), ['deposit'], 'the payment is offered again');

  await fstore.markApPaid(t.s, { id: bill.id, unpaid: '1' });
  const p1 = (await lines(t.projectId, "fitid='P1'"))[0];
  assert.deepEqual([p1.status, Number(p1.journal_id)], ['new', 0], 'the bill line is back in New');
  assert.equal(await count('SELECT COUNT(*) AS n FROM books_bank_matches WHERE project_id=?', [t.projectId]), 0);
  await review.matchLine(t.s, { line_id: p1.id, candidate: `bill:${bill.id}` });
  d1 = (await lines(t.projectId, "fitid='P1'"))[0];
  assert.equal(d1.status, 'matched', 'the freed line can be matched again');
  await balanced(t.projectId);
});
