// test/books-entry-edit.test.js — Books: click any entry, open its source, edit/delete manual entries, remove a
// source from Books (Marcos 2026-10-08), plus the Books Home fixes of the same day: undated import rows post on their
// own date (text date, else the job's date) not the import day, Repost re-dates entries posted on the wrong day, the
// month margin shows "—" under $1 of income, and the Jobs chip names each difference instead of summing them.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { tx, createContactTx } = await import('../src/crm/store.js');
const pay = await import('../src/crm/payments.js');
const fstore = await import('../src/field/store.js');
const charts = await import('../src/books/charts.js');
const L = await import('../src/books/ledger.js');
const hooks = await import('../src/books/hooks.js');
const reports = await import('../src/books/reports.js');
const recon = await import('../src/books/reconcile.js');
const backfill = await import('../src/books/backfill.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });
async function book(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}`, plan: 'pro' });
  await setWorkspaceApps(workspaceId, ['books'], { source: 'owner' });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Book', `${email.split('@')[0]}.example`])).insertId;
  const s = { workspaceId, projectId, userId };
  await tx((db) => charts.seedChart(db, s, 'contractor'));
  await q("UPDATE books_settings SET backfill_from='2026-01-01' WHERE project_id=?", [projectId]);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const r = await b.post(`/field/board?format=json&project=${projectId}`, { action: 'create', customer_name: 'Ann Lee', price: '5000' });
  assert.equal(r.statusCode, 200, r.body);
  const contact = await createContactTx(s, { name: 'Bo Ray', email: 'bo@example.com' });
  const acct = async (number) => Number((await one('SELECT id FROM books_accounts WHERE project_id=? AND number=?', [projectId, number])).id);
  return { s, b, projectId, workspaceId, userId, jobId: Number(r.json().result.id), contactId: contact.id, acct };
}
const entryOf = (pid, kind, id) => one('SELECT * FROM books_journal WHERE project_id=? AND source_kind=? AND source_id=? AND reversal_of_id=0 ORDER BY id DESC LIMIT 1', [pid, kind, id]);
const liveOf = (pid, kind, id) => one('SELECT * FROM books_journal WHERE project_id=? AND source_kind=? AND source_id=? AND reversal_of_id=0 AND locked=0', [pid, kind, id]);
const day = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
async function manual(t, date = '2026-03-05', amount = 250000n) {
  return tx(async (db) => L.post(db, t.s, { kind: 'manual', date, memo: 'Owner put money in', lines: [
    { account_id: await t.acct('1000'), debit: amount, basis: 'both' }, { account_id: await t.acct('3100'), credit: amount, basis: 'both' }] }));
}
async function invoice(t, price = '1035') {
  const d = await pay.createDocument(t.s, { kind: 'invoice', contact_id: t.contactId, due_date: '2099-12-31' });
  await pay.addLine(t.s, { document_id: d.id, description: 'Repair', quantity: '1', unit_price: price, taxable: '0' });
  await pay.finalize(t.s, { document_id: d.id });
  return d.id;
}

test('every Books list row links to its entry page (Journal, Account Register, General Ledger, Journal Report, Trial Balance drill-down)', async () => {
  const t = await book('links@example.com');
  const m = await manual(t);
  const href = `/books/journal-entry?project=${t.projectId}&id=${m.id}`;
  const j = (await t.b.get(`/books/journal?format=json&project=${t.projectId}`)).json();
  assert.equal(j.tables[0].rows[0].href, href);
  assert.equal(j.tables[0].columns.find((c) => c.key === 'entry').link, 'href', 'the entry number cell is a link');
  const html = await t.b.get(`/books/journal?project=${t.projectId}`);
  assert.ok(html.body.includes(`href="${href.replace(/&/g, '&amp;')}"`) || html.body.includes(`href="${href}"`), 'the journal page renders the link');
  const reg = (await t.b.get(`/books/account?format=json&project=${t.projectId}&id=${await t.acct('1000')}`)).json();
  assert.equal(reg.tables[0].rows[0].href, href);
  const gl = (await t.b.get(`/books/general-ledger?format=json&project=${t.projectId}&from=2026-01-01&to=2026-12-31`)).json();
  assert.ok(gl.tables[0].rows.filter((r) => r.entry).every((r) => r.href === href && r.actions[0].href === href));
  const jr = (await t.b.get(`/books/journal-report?format=json&project=${t.projectId}&from=2026-01-01&to=2026-12-31`)).json();
  assert.ok(jr.tables[0].rows.length === 2 && jr.tables[0].rows.every((r) => r.href === href));
  const tb = (await t.b.get(`/books/trial-balance?format=json&project=${t.projectId}&as_of=2026-12-31`)).json();
  const cash = tb.tables[0].rows.find((r) => r.number === '1000');
  assert.match(cash.href, new RegExp(`^/books/account\\?project=${t.projectId}&id=${await t.acct('1000')}&basis=cash&to=2026-12-31$`));
});

test('"Open the source" goes to the page that holds the record, per kind', async () => {
  const t = await book('source@example.com');
  const inv = await invoice(t);
  await pay.recordPayment(t.s, { document_id: inv, amount: '35.00', method: 'check', received_on: '2026-10-07', request_key: randomUUID() });
  const pmt = await one('SELECT id FROM crm_manual_payments WHERE document_id=?', [inv]);
  const ar = await fstore.addAr(t.s, { job_id: t.jobId, amount: '1000', paid: '400', invoice_date: '2026-04-01' });
  const cost = await fstore.addCost(t.s, { job_id: t.jobId, materials: '300', cost_date: '2026-04-02' });
  const ap = await fstore.addAp(t.s, { job_id: t.jobId, supplier: 'ABC Supply', amount: '150', invoice_date: '2026-04-03' });
  const exp = await tx((db) => fstore.insertCompanyExpense(db, t.s, { supplier: 'Verizon', invoice_no: 'V-9', amount: '85.50', invoice_date: '2026-04-04' }));
  const m = await manual(t);
  const job = `/field/job?project=${t.projectId}&job=${t.jobId}&tab=`;
  const cases = [
    ['invoice', inv, `/crm/payments?project=${t.projectId}&tab=invoices&doc=${inv}`],
    ['payment', pmt.id, `/crm/payments?project=${t.projectId}&tab=invoices&doc=${inv}`],
    ['ar', ar.id, `${job}ar`], ['ar_payment', ar.id, `${job}ar`],
    ['cost', cost.id, `${job}costing`], ['bill', ap.id, `${job}ap`],
    ['expense', exp.id, `/field/expenses?project=${t.projectId}&search=V-9#expense-${exp.id}`],
  ];
  for (const [kind, id, want] of cases) {
    const e = await entryOf(t.projectId, kind, id);
    assert.ok(e, `${kind} posted`);
    const page = await t.b.get(`/books/journal-entry?format=json&project=${t.projectId}&id=${e.id}`);
    assert.equal(page.statusCode, 200, page.body);
    assert.equal(page.json().extra.source_link.href, want, kind);
    const html = await t.b.get(`/books/journal-entry?project=${t.projectId}&id=${e.id}`);
    assert.match(html.body, /data-open-source/);
    assert.match(html.body, /Edit it there; Books updates itself/);
  }
  const mp = (await t.b.get(`/books/journal-entry?format=json&project=${t.projectId}&id=${m.id}`)).json();
  assert.equal(mp.extra.source_link.href, null, 'a manual entry has no source page');
  // A deleted company expense: its entry is reversed and the source link says it is gone.
  const del = await t.b.post(`/field/expenses?format=json&project=${t.projectId}`, { action: 'remove-expense', id: String(exp.id) });
  assert.equal(del.statusCode, 200, del.body);
  assert.equal(await liveOf(t.projectId, 'expense', exp.id), null, 'deleting the expense reversed its entry');
  const gone = (await t.b.get(`/books/journal-entry?format=json&project=${t.projectId}&id=${(await entryOf(t.projectId, 'expense', exp.id)).id}`)).json();
  assert.match(gone.extra.source_link.note, /was deleted/);
});

test('manual Edit = reversal on its own date + a new entry linked to it; Delete = reversal; both refused in a closed period without a reason', async () => {
  const t = await book('manual@example.com');
  const m = await manual(t, '2026-03-05');
  const form = await t.b.get(`/books/journal-new?format=json&project=${t.projectId}&edit=${m.id}`);
  assert.equal(form.statusCode, 200, form.body);
  assert.equal(form.json().extra.body.line_debit_0, '2500.00', 'the form opens prefilled');
  const body = { ...form.json().extra.body, action: 'post-entry', replaces: String(m.id), line_debit_0: '2400.00', line_credit_1: '2400.00' };
  const saved = await t.b.post(`/books/journal-new?format=json&project=${t.projectId}&edit=${m.id}`, body);
  assert.equal(saved.statusCode, 200, saved.body);
  const neu = await one('SELECT * FROM books_journal WHERE replaces_id=?', [m.id]);
  assert.ok(neu, 'the corrected entry is linked to the old one');
  const rev = await one('SELECT * FROM books_journal WHERE reversal_of_id=?', [m.id]);
  assert.equal(day(rev.entry_date), '2026-03-05', 'the old entry is reversed on its own date');
  assert.equal(Number((await one('SELECT locked FROM books_journal WHERE id=?', [m.id])).locked), 1);
  const cash = await one("SELECT SUM(l.debit_cents)-SUM(l.credit_cents) AS n FROM books_journal_lines l JOIN books_accounts a ON a.id=l.account_id WHERE l.project_id=? AND a.number='1000'", [t.projectId]);
  assert.equal(Number(cash.n), 240000, 'only the corrected amount remains');
  assert.ok(await one("SELECT id FROM crm_activity WHERE action='books.entry.edited' AND entity_id=?", [neu.id]));
  const page = (await t.b.get(`/books/journal-entry?format=json&project=${t.projectId}&id=${m.id}`)).json();
  assert.equal(Number(page.extra.replaced_by.id), Number(neu.id));

  // Delete: a reversal, the entry stays on file as reversed.
  const d = await t.b.post(`/books/journal-entry?format=json&project=${t.projectId}&id=${neu.id}`, { action: 'delete-entry', journal_id: String(neu.id) });
  assert.equal(d.statusCode, 200, d.body);
  assert.ok(await one('SELECT id FROM books_journal WHERE reversal_of_id=?', [neu.id]));
  assert.ok(await one('SELECT id FROM books_journal WHERE id=?', [neu.id]), 'never hard-deleted');
  assert.ok(await one("SELECT id FROM crm_activity WHERE action='books.entry.deleted' AND entity_id=?", [neu.id]));

  // Closed period: refused without a reason, allowed for books.close with one (logged as an override).
  const old = await manual(t, '2026-02-10', 1000n);
  await L.setClosingDate(t.s, { closing_date: '2026-02-28' });
  await assert.rejects(L.deleteManual(t.s, { journal_id: old.id }, { mayOverride: true }), /closed through 2026-02-28/);
  await assert.rejects(L.deleteManual(t.s, { journal_id: old.id, override_reason: 'typo' }, { mayOverride: false }), /closed through/, 'without books.close the reason is ignored');
  await assert.rejects(L.editManual(t.s, { replaces: old.id, entry_date: '2026-03-02', line_account_0: await t.acct('1000'), line_debit_0: '9', line_account_1: await t.acct('3100'), line_credit_1: '9' }, { mayOverride: true }), /closed through/);
  assert.equal(Number((await one('SELECT locked FROM books_journal WHERE id=?', [old.id])).locked), 0, 'nothing changed');
  const r = await L.deleteManual(t.s, { journal_id: old.id, override_reason: 'owner typo' }, { mayOverride: true });
  assert.ok(await one('SELECT id FROM books_close_overrides WHERE journal_id=?', [r.id]));
  // A source entry cannot be edited or deleted as manual.
  const cost = await fstore.addCost(t.s, { job_id: t.jobId, materials: '10', cost_date: '2026-04-02' });
  await assert.rejects(L.deleteManual(t.s, { journal_id: (await entryOf(t.projectId, 'cost', cost.id)).id }), /Open the source/);
});

test('Remove from Books = reversal + exclusion; back-fill and Repost skip it; Include again re-posts; Books vs Jobs explains it', async () => {
  const t = await book('exclude@example.com');
  const cost = await fstore.addCost(t.s, { job_id: t.jobId, materials: '600', cost_date: '2026-04-02' });
  const e = await entryOf(t.projectId, 'cost', cost.id);
  const refused = await t.b.post(`/books/journal-entry?format=json&project=${t.projectId}&id=${e.id}`, { action: 'remove-source', journal_id: String(e.id) });
  assert.equal(refused.statusCode, 400, 'a reason is required');
  const r = await t.b.post(`/books/journal-entry?format=json&project=${t.projectId}&id=${e.id}`, { action: 'remove-source', journal_id: String(e.id), reason: 'typed 600 for 60' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(await liveOf(t.projectId, 'cost', cost.id), null, 'the entry is reversed');
  const x = await one('SELECT * FROM books_exclusions WHERE project_id=? AND source_kind=? AND source_id=?', [t.projectId, 'cost', cost.id]);
  assert.equal(x.reason, 'typed 600 for 60');
  assert.ok(await one("SELECT id FROM crm_activity WHERE action='books.excluded'"));
  const n = async () => Number((await one('SELECT COUNT(*) AS n FROM books_journal WHERE project_id=?', [t.projectId])).n);
  const before = await n();
  // The hook (a sheet edit restating the row), the back-fill and Repost all post nothing for it.
  await tx((db) => hooks.costPosted(db, t.s, cost.id));
  await backfill.runBackfill(t.s, { from: '2026-01-01' });
  const rec = await recon.reconcile(t.s);
  const diff = rec.differences.find((d) => d.kind === 'cost' && d.id === cost.id);
  assert.equal(diff.why, 'Removed from Books: typed 600 for 60');
  assert.equal(diff.excluded, true);
  assert.equal(rec.repostable, 0);
  assert.ok(rec.measures.find((m) => m.key === 'costs').why.some((w) => /Removed from Books: typed 600 for 60/.test(w)));
  const rp = await recon.repost(t.s);
  assert.equal(rp.skipped_removed, 1);
  assert.equal(await n(), before, 'hook, back-fill and repost posted nothing');
  const page = await t.b.get(`/books/journal-entry?project=${t.projectId}&id=${e.id}`);
  assert.match(page.body, /Removed from Books: typed 600 for 60/);
  assert.match(page.body, /Include again/);
  // Include again: the record posts as it is now, as its next version.
  const inc = await t.b.post(`/books/journal-entry?format=json&project=${t.projectId}&id=${e.id}`, { action: 'include-again', journal_id: String(e.id) });
  assert.equal(inc.statusCode, 200, inc.body);
  assert.equal(await one('SELECT id FROM books_exclusions WHERE project_id=?', [t.projectId]), null);
  const live = await liveOf(t.projectId, 'cost', cost.id);
  assert.ok(live && Number(live.source_seq) > 0, 're-posted as the next version');
  assert.equal((await recon.reconcile(t.s)).balanced, true);
  // An invoice removed and included again (its hook normally skips anything already posted).
  const inv = await invoice(t, '500');
  const ie = await entryOf(t.projectId, 'invoice', inv);
  const { removeSource, includeAgain } = await import('../src/books/exclusions.js');
  await removeSource(t.s, { journal_id: ie.id, reason: 'duplicate' });
  assert.equal(await liveOf(t.projectId, 'invoice', inv), null);
  await includeAgain(t.s, { journal_id: ie.id });
  assert.ok(await liveOf(t.projectId, 'invoice', inv), 'the invoice posts again');
  // Only books.close may remove: a member with books.view + books.edit is refused.
  const uid = (await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, 'ed@example.com', hashPassword('longenough123'), 'member'])).insertId;
  const role = (await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [t.workspaceId, 'Bookkeeper', JSON.stringify(['books.view', 'books.edit', 'money.view'])])).insertId;
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [t.workspaceId, uid, role]);
  const mb = createBrowser(app, { cookie: `rh_session=${session(uid, t.workspaceId)}` });
  const no = await mb.post(`/books/journal-entry?format=json&project=${t.projectId}&id=${ie.id}`, { action: 'remove-source', journal_id: String(ie.id), reason: 'x' });
  assert.equal(no.statusCode, 403, no.body);
});

test('undated import rows post on their own date (text date, else the job date), not the import day; Repost re-dates old ones once', async () => {
  const t = await book('dates@example.com');
  await q("UPDATE field_jobs SET date_received='2026-06-24' WHERE id=?", [t.jobId]);
  assert.equal(hooks.textDate('Jose Valle JR  7/20- 24/26 7/16/26'), '2026-07-20');
  assert.equal(hooks.textDate('Workspace Owner 7/22/26'), '2026-07-22');
  assert.equal(hooks.textDate('Check 2859 - June 22-26', null), null);
  const cost = await fstore.addCost(t.s, { job_id: t.jobId, materials: '1100', source: 'import' });
  assert.equal(day((await liveOf(t.projectId, 'cost', cost.id)).entry_date), '2026-06-24', 'no cost date: the job date');
  const ap = await fstore.addAp(t.s, { job_id: t.jobId, supplier: 'Jose Valle', invoice_no: 'Jose Valle JR  7/20- 24/26 7/16/26', amount: '960', source: 'sheet' });
  assert.equal(day((await liveOf(t.projectId, 'bill', ap.id)).entry_date), '2026-07-20', 'a date written in the invoice no');
  const exp = await tx((db) => fstore.insertCompanyExpense(db, t.s, { supplier: 'Unknown supplier', invoice_no: 'Workspace Owner 7/22/26', amount: '1000', source: 'import' }));
  assert.equal(day((await liveOf(t.projectId, 'expense', exp.id)).entry_date), '2026-07-22');

  // The live book before this fix: the same rows posted on the import day. Repost re-dates them, once.
  await q("UPDATE books_journal SET entry_date='2026-10-03' WHERE project_id=? AND reversal_of_id=0 AND source_kind IN ('cost','bill','expense') AND source_id IN (?,?,?)", [t.projectId, cost.id, ap.id, exp.id]);
  const octNet = async () => Number((await one(`SELECT COALESCE(SUM(l.debit_cents)-SUM(l.credit_cents),0) AS n FROM books_journal_lines l JOIN books_journal j ON j.id=l.journal_id JOIN books_accounts a ON a.id=l.account_id
    WHERE l.project_id=? AND a.type='expense' AND l.basis IN ('accrual','both') AND j.entry_date BETWEEN '2026-10-01' AND '2026-10-31'`, [t.projectId])).n);
  assert.equal(await octNet(), 306000);
  const before = await recon.reconcile(t.s);
  assert.equal(before.misdated, 3, 'the three import rows');
  const p = await recon.repost(t.s);
  assert.equal(p.redated, 3, JSON.stringify(p));
  assert.equal(await octNet(), 0, 'nothing of theirs is left in October: each reversal there cancels the old entry');
  assert.equal(day((await liveOf(t.projectId, 'cost', cost.id)).entry_date), '2026-06-24');
  assert.equal((await recon.reconcile(t.s)).misdated, 0);
  const again = await recon.repost(t.s);
  assert.equal(again.redated, 0, 'twice is harmless');
  assert.equal((await recon.reconcile(t.s)).balanced, true);
  // A row entered in the app with no date keeps its entry day.
  const appCost = await fstore.addCost(t.s, { job_id: t.jobId, materials: '50', cost_date: '' });
  const appDay = day((await one('SELECT created_at FROM field_costs WHERE id=?', [appCost.id])).created_at);
  assert.equal(day((await liveOf(t.projectId, 'cost', appCost.id)).entry_date), appDay);
});

test('Home: margin is "—" under $1 of income; the Jobs chip names each difference instead of summing them', async () => {
  assert.equal(recon.summarize({ billed: 0, collected: 0 }), 'Balanced');
  assert.equal(recon.summarize({ billed: -295000, collected: 0 }), 'Off by $2,950.00');
  assert.equal(recon.summarize({ billed: -295000, collected: -295000, costs: 0 }), '2 differences: billed -$2,950.00, collected -$2,950.00');
  const t = await book('home@example.com');
  await tx(async (db) => L.post(db, t.s, { kind: 'manual', date: '2026-04-03', lines: [{ account_id: await t.acct('1100'), debit: 50n, basis: 'both' }, { account_id: await t.acct('4000'), credit: 50n, basis: 'both' }] }));
  await tx(async (db) => L.post(db, t.s, { kind: 'manual', date: '2026-04-04', lines: [{ account_id: await t.acct('5000'), debit: 80000n, basis: 'both' }, { account_id: await t.acct('1000'), credit: 80000n, basis: 'both' }] }));
  const tiles = await reports.homeTiles(t.s, '2026-04-20');
  assert.equal(tiles.net_mtd_cents, -79950n);
  assert.equal(tiles.margin_pct, null, '50 cents of income: no margin');
  await tx(async (db) => L.post(db, t.s, { kind: 'manual', date: '2026-04-05', lines: [{ account_id: await t.acct('1100'), debit: 200000n, basis: 'both' }, { account_id: await t.acct('4000'), credit: 200000n, basis: 'both' }] }));
  assert.equal((await reports.homeTiles(t.s, '2026-04-20')).margin_pct, 60);
  // Two differences on one job: billed and collected each $2,950 short, named apart.
  const ar = await fstore.addAr(t.s, { job_id: t.jobId, amount: '2950', paid: '2950', invoice_date: '2026-04-01' });
  for (const k of ['ar', 'ar_payment']) {
    const e = await entryOf(t.projectId, k, ar.id);
    await q('DELETE FROM books_journal_lines WHERE journal_id=?', [e.id]);
    await q('DELETE FROM books_journal WHERE id=?', [e.id]);
  }
  const r = await recon.reconcile(t.s);
  assert.equal(r.per_job.find((j) => j.job_id === t.jobId).verdict, '2 differences: billed -$2,950.00, collected -$2,950.00');
  const home = await t.b.get(`/books/home?project=${t.projectId}`);
  assert.doesNotMatch(home.body, /Off by \$5,900/);
});

test('Record deposit moves payments from 1050 to the bank; a payment is deposited once; the setting routes new payments to the bank; the trial balance still balances', async () => {
  const t = await book('deposit@example.com');
  const deposits = await import('../src/books/deposits.js');
  const inv = await invoice(t, '1000');
  await pay.recordPayment(t.s, { document_id: inv, amount: '600.00', method: 'check', received_on: '2026-04-10', request_key: randomUUID() });
  const ar = await fstore.addAr(t.s, { job_id: t.jobId, amount: '2950', paid: '2950', invoice_date: '2026-04-12' });
  const bal = async (number) => Number((await one('SELECT COALESCE(SUM(l.debit_cents)-SUM(l.credit_cents),0) AS n FROM books_journal_lines l JOIN books_accounts a ON a.id=l.account_id WHERE l.project_id=? AND a.number=? AND l.basis IN (\'accrual\',\'both\')', [t.projectId, number])).n);
  assert.equal(await bal('1050'), 355000);
  const open = await deposits.undeposited(t.s);
  assert.equal(open.length, 2);
  assert.ok(open.find((i) => i.kind === 'ar_payment' && i.job_code), 'each line shows its job');
  // The page lists them; Home offers the deposit; the 1050 register links to it.
  const page = (await t.b.get(`/books/deposit?format=json&project=${t.projectId}`)).json();
  assert.equal(page.extra.items.length, 2);
  assert.match((await t.b.get(`/books/home?project=${t.projectId}`)).body, /data-deposit/);
  const reg = (await t.b.get(`/books/account?format=json&project=${t.projectId}&id=${await t.acct('1050')}`)).json();
  assert.equal(reg.extra.links[0].href, `/books/deposit?project=${t.projectId}`);
  // Deposit the A/R payment only.
  const r = await t.b.post(`/books/deposit?format=json&project=${t.projectId}`, { action: 'record-deposit', picked: '1', items: `ar_payment:${ar.id}`, deposit_date: '2026-04-15' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(await bal('1050'), 60000);
  assert.equal(await bal('1000'), 295000);
  const twice = await t.b.post(`/books/deposit?format=json&project=${t.projectId}`, { action: 'record-deposit', picked: '1', items: `ar_payment:${ar.id}`, deposit_date: '2026-04-15' });
  assert.equal(twice.statusCode, 409, 'a payment can only be deposited once');
  assert.match(twice.json().error, /already deposited/);
  assert.equal(await bal('1000'), 295000);
  const none = await t.b.post(`/books/deposit?format=json&project=${t.projectId}`, { action: 'record-deposit', picked: '1', deposit_date: '2026-04-15' });
  assert.equal(none.statusCode, 400, 'nothing ticked deposits nothing');
  // Deposit everything up to a date: each on its own date.
  const h = await deposits.depositHistory(t.s, { up_to: '2026-04-30' });
  assert.equal(h.count, 1);
  assert.equal(await bal('1050'), 0);
  assert.equal(await bal('1000'), 355000);
  const pe = await one("SELECT entry_date FROM books_journal WHERE project_id=? AND source_kind='deposit' AND reversal_of_id=0 ORDER BY id DESC LIMIT 1", [t.projectId]);
  assert.equal(day(pe.entry_date), '2026-04-10');
  // Undo a deposit frees its payment.
  const dep = await one("SELECT id FROM books_journal WHERE project_id=? AND source_kind='deposit' AND reversal_of_id=0 ORDER BY id LIMIT 1", [t.projectId]);
  const u = await t.b.post(`/books/journal-entry?format=json&project=${t.projectId}&id=${dep.id}`, { action: 'undo-deposit', journal_id: String(dep.id) });
  assert.equal(u.statusCode, 200, u.body);
  assert.equal(await bal('1050'), 295000);
  assert.equal((await deposits.undeposited(t.s)).length, 1);
  // Payments go straight to Checking: new payments only.
  const set = await t.b.post(`/books/settings?format=json&project=${t.projectId}`, { action: 'set-payments-to-bank', payments_to_bank: '1' });
  assert.equal(set.statusCode, 200, set.body);
  await pay.recordPayment(t.s, { document_id: inv, amount: '400.00', method: 'cash', received_on: '2026-04-20', request_key: randomUUID() });
  assert.equal(await bal('1050'), 295000, 'the new payment did not touch Undeposited Funds');
  assert.equal(await bal('1000'), 100000, '600 deposited + 400 straight to the bank');
  // A restated old A/R payment keeps the account it posted to.
  await q('UPDATE field_ar SET paid_cents=200000 WHERE id=?', [ar.id]);
  await tx((db) => hooks.arPosted(db, t.s, ar.id));
  assert.equal(await bal('1050'), 200000);
  const tb = await reports.trialBalance(t.s, { asOf: '2026-12-31' });
  assert.equal(tb.debit_total, tb.credit_total);
  const cash = await reports.trialBalance(t.s, { asOf: '2026-12-31', basis: 'cash' });
  assert.equal(cash.debit_total, cash.credit_total);
  const after = await fstore.addAr(t.s, { job_id: t.jobId, amount: '100', paid: '100', invoice_date: '2026-04-21' });
  assert.equal(await bal('1050'), 200000, 'a new A/R payment goes to the bank too');
  assert.equal((await recon.reconcile(t.s)).differences.filter((d) => d.kind === 'ar_payment').length, 0, 'Books vs Jobs counts a payment that went straight to the bank as collected');
  assert.ok(after.id);
});
