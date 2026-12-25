// Job-page status uses the board move. Job A/R can be marked paid. A cash book still shows A/R and A/P
// from the accrual ledger, and an owner can post job A/R rows that never reached the journal.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { tx } = await import('../src/crm/store.js');
const fstore = await import('../src/field/store.js');
const charts = await import('../src/books/charts.js');
const reports = await import('../src/books/reports.js');
const backfill = await import('../src/books/backfill.js');
const items = await import('../src/books/open-items.js');
const sync = await import('../src/field/sheet-sync.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });

async function world(email, { live = true, apps = ['books', 'field'] } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}`, plan: 'pro' });
  await setWorkspaceApps(workspaceId, apps, { source: 'owner' });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Book', `${email.split('@')[0]}.example`])).insertId;
  const s = { workspaceId, projectId, userId };
  await tx((db) => charts.seedChart(db, s, 'contractor'));
  if (live) await q("UPDATE books_settings SET backfill_from='2020-01-01', accounting_basis='cash' WHERE project_id=?", [projectId]);
  else await q("UPDATE books_settings SET accounting_basis='cash' WHERE project_id=?", [projectId]);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { s, projectId, workspaceId, userId, b };
}

test('the job page moves status the way the board does, including Paid', async () => {
  const t = await world('status@example.com', { live: false, apps: ['field'] });
  await q('INSERT INTO field_sync_settings (workspace_id, project_id, enabled) VALUES (?,?,1)', [t.workspaceId, t.projectId]);
  const job = await fstore.createJobTx(t.s, { customer_name: 'Ann Lee' });
  assert.equal(job.status, 'Needs Bid');
  const page = await t.b.get(`/field/job?project=${t.projectId}&job=${job.id}`);
  assert.equal(page.statusCode, 200, page.body);
  assert.match(page.body, /id="job-status"/);
  assert.match(page.body, /name="expected_status"/);
  assert.match(page.body, /<option[^>]*>Paid<\/option>/);
  const stale = await t.b.post(`/field/job?format=json&project=${t.projectId}&job=${job.id}`, { action: 'move', job_id: String(job.id), status: 'Scheduled', expected_status: 'Sold' });
  assert.equal(stale.statusCode, 409);
  assert.match(stale.json().error, /Refresh/);
  assert.equal((await one('SELECT status FROM field_jobs WHERE id=?', [job.id])).status, 'Needs Bid');
  const moved = await t.b.post(`/field/job?format=json&project=${t.projectId}&job=${job.id}&tab=overview`, { action: 'move', job_id: String(job.id), status: 'Paid', expected_status: 'Needs Bid' });
  assert.equal(moved.statusCode, 200, moved.body);
  assert.equal(moved.json().result.status, 'Paid');
  assert.match(String(moved.json().redirect || ''), /tab=overview/);
  const log = await one("SELECT kind, said FROM field_log WHERE job_id=? AND kind='status' ORDER BY id DESC LIMIT 1", [job.id]);
  assert.equal(log.kind, 'status');
  assert.match(log.said, /Needs Bid → Paid/);
  const box = await one("SELECT entity, state FROM field_sync_outbox WHERE project_id=? AND entity='job' AND entity_id=?", [t.projectId, job.id]);
  assert.equal(box.state, 'pending');
  const uid = (await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, 'viewer-status@example.com', hashPassword('longenough123'), 'member'])).insertId;
  const role = (await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [t.workspaceId, 'View only', JSON.stringify(['jobs.view'])])).insertId;
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [t.workspaceId, uid, role]);
  const viewer = createBrowser(app, { cookie: `rh_session=${session(uid, t.workspaceId)}` });
  const denied = await viewer.post(`/field/job?format=json&project=${t.projectId}&job=${job.id}`, { action: 'move', job_id: String(job.id), status: 'Scheduled', expected_status: 'Paid' });
  assert.equal(denied.statusCode, 403);
  assert.equal((await one('SELECT status FROM field_jobs WHERE id=?', [job.id])).status, 'Paid');
});

test('marking job A/R paid, partial, and unpaid restates the ledger and stays off the sheet push', async () => {
  const t = await world('arpay@example.com');
  await q('INSERT INTO field_sync_settings (workspace_id, project_id, enabled) VALUES (?,?,1)', [t.workspaceId, t.projectId]);
  assert.deepEqual(sync.MODES.ar, ['off', 'pull']);
  const job = await fstore.createJobTx(t.s, { customer_name: 'Ann Lee' });
  const ar = await fstore.addAr(t.s, { job_id: job.id, amount: '100.00', paid: '0', invoice_date: '2026-04-01', invoice_no: 'AR-1' });
  const partial = await fstore.markArPaid(t.s, { id: ar.id, paid: '40.00', paid_at: '2026-04-09' });
  assert.equal(partial.paid_cents, 4000);
  assert.equal(partial.paid_on, '2026-04-09');
  let row = await one('SELECT paid_cents FROM field_ar WHERE id=?', [ar.id]);
  assert.equal(Number(row.paid_cents), 4000);
  let said = await one("SELECT said FROM field_log WHERE job_id=? AND said LIKE 'A/R:%paid%' ORDER BY id DESC LIMIT 1", [job.id]);
  assert.match(said.said, /paid \$40\.00 on 2026-04-09/);
  assert.match(said.said, /invoice date/);
  const pay = await q(`SELECT a.detail_type, l.basis, l.debit_cents, l.credit_cents FROM books_journal_lines l
    JOIN books_journal j ON j.id=l.journal_id JOIN books_accounts a ON a.id=l.account_id
    WHERE j.source_kind='ar_payment' AND j.source_id=? AND j.locked=0 AND j.reversal_of_id=0`, [ar.id]);
  assert.ok(pay.some((l) => l.detail_type === 'accounts_receivable' && l.basis === 'accrual' && Number(l.credit_cents) === 4000));
  const full = await t.b.post(`/field/job?format=json&project=${t.projectId}&job=${job.id}&tab=ar`, { action: 'mark-ar-paid', id: String(ar.id), paid_at: '2026-04-10' });
  assert.equal(full.statusCode, 200, full.body);
  assert.equal(Number((await one('SELECT paid_cents FROM field_ar WHERE id=?', [ar.id])).paid_cents), 10000);
  const box = await one("SELECT state FROM field_sync_outbox WHERE project_id=? AND entity='ar' AND entity_id=?", [t.projectId, ar.id]);
  assert.equal(box.state, 'pending');
  const page = await t.b.get(`/books/receivables?project=${t.projectId}&state=paid`);
  assert.match(page.body, /Mark paid|Undo paid/);
  assert.match(page.body, /AR-1/);
  assert.match(page.body, /value="mark-ar-paid"|value="mark-ar-unpaid"/);
  const undone = await t.b.post(`/books/receivables?format=json&project=${t.projectId}&state=all`, { action: 'mark-ar-unpaid', id: String(ar.id) });
  assert.equal(undone.statusCode, 200, undone.body);
  assert.equal(Number((await one('SELECT paid_cents FROM field_ar WHERE id=?', [ar.id])).paid_cents), 0);
  const livePay = await one("SELECT id FROM books_journal WHERE source_kind='ar_payment' AND source_id=? AND locked=0 AND reversal_of_id=0", [ar.id]);
  assert.equal(livePay, null);
  const open = await items.listOpenItems(t.s, 'ar', { state: 'open' }, '2026-04-10');
  assert.equal(open.tie.matched, true);
  assert.equal(open.tie.books_cents, 10000);
  const uid = (await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, 'nomoney-ar@example.com', hashPassword('longenough123'), 'member'])).insertId;
  const role = (await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [t.workspaceId, 'See money', JSON.stringify(['books.view', 'jobs.view', 'money.view'])])).insertId;
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [t.workspaceId, uid, role]);
  const reader = createBrowser(app, { cookie: `rh_session=${session(uid, t.workspaceId)}` });
  const no = await reader.post(`/field/receivables?format=json&project=${t.projectId}`, { action: 'mark-ar-paid', id: String(ar.id) });
  assert.equal(no.statusCode, 403);
  assert.equal(Number((await one('SELECT paid_cents FROM field_ar WHERE id=?', [ar.id])).paid_cents), 0);
});

test('a cash book shows a new job A/R line on the accrual account, and a missing account rolls the save back', async () => {
  const t = await world('arcash@example.com');
  assert.equal(await charts.accountingBasis(t.s), 'cash');
  const job = await fstore.createJobTx(t.s, { customer_name: 'Ann Lee' });
  const ar = await fstore.addAr(t.s, { job_id: job.id, amount: '80.00', paid: '0', invoice_date: '2002-09-21', invoice_no: 'OLD-AR' });
  await fstore.addAp(t.s, { job_id: job.id, supplier: 'Supply Co', amount: '25.00', invoice_date: '2026-04-02' });
  const lines = await q(`SELECT a.detail_type, l.basis, l.debit_cents FROM books_journal_lines l
    JOIN books_journal j ON j.id=l.journal_id JOIN books_accounts a ON a.id=l.account_id
    WHERE j.source_kind='ar' AND j.source_id=? AND j.locked=0`, [ar.id]);
  assert.ok(lines.some((l) => l.detail_type === 'accounts_receivable' && l.basis === 'accrual' && Number(l.debit_cents) === 8000));
  assert.ok(lines.every((l) => l.basis === 'accrual'), 'the receivable itself is not a cash line');
  const accounts = await charts.listAccounts(t.s, { basis: 'cash' });
  const arAcct = accounts.find((a) => a.detail_type === 'accounts_receivable');
  const apAcct = accounts.find((a) => a.detail_type === 'accounts_payable');
  const income = accounts.find((a) => a.number === '4000');
  assert.equal(arAcct.balance_basis, 'accrual');
  assert.equal(arAcct.balance_cents, 8000n);
  assert.equal(apAcct.balance_basis, 'accrual');
  assert.equal(apAcct.balance_cents, 2500n);
  assert.equal(income.balance_basis, 'cash');
  assert.equal(income.balance_cents, 0n, 'cash income does not include the accrual credit');
  const reg = await charts.accountRegister(t.s, { id: arAcct.id, basis: 'cash' });
  assert.equal(reg.basis, 'accrual');
  assert.equal(reg.accrual_locked, true);
  assert.equal(reg.closing_cents, 8000n);
  assert.equal(reg.rows.length, 1);
  const tiles = await reports.homeTiles(t.s, '2026-10-09', 'cash');
  assert.equal(tiles.basis, 'cash');
  assert.equal(tiles.ar_cents, 8000n);
  assert.equal(tiles.ap_cents, 2500n);
  const html = await t.b.get(`/books/receivables?project=${t.projectId}`);
  assert.match(html.body, /OLD-AR/);
  assert.match(html.body, /always the accrual Accounts Receivable/);
  assert.match(html.body, /Post missing job A\/R/);
  const chart = await t.b.get(`/books/accounts?project=${t.projectId}&basis=cash`);
  assert.match(chart.body, /accrual ledger/);
  assert.match(chart.body, /80\.00/);
  const register = await t.b.get(`/books/account?format=json&project=${t.projectId}&id=${arAcct.id}&basis=cash`);
  assert.equal(register.json().extra.accrual_locked, true);
  assert.equal(register.json().extra.filters.basis, 'accrual');
  assert.equal(register.json().kpis.find((k) => k.label === 'Closing').value, '$80.00');
  await q("UPDATE books_accounts SET detail_type='' WHERE project_id=? AND detail_type='accounts_receivable'", [t.projectId]);
  await assert.rejects(() => fstore.addAr(t.s, { job_id: job.id, amount: '5.00', invoice_date: '2026-04-01', invoice_no: 'NOPE' }), /accounts receivable/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_ar WHERE invoice_no=?', ['NOPE'])).n), 0);
});

test('an owner reposts job A/R that was saved before the ledger was on, and a second run posts nothing', async () => {
  const t = await world('arrepost@example.com', { live: false });
  const job = await fstore.createJobTx(t.s, { customer_name: 'Una Posted' });
  const ar = await fstore.addAr(t.s, { job_id: job.id, amount: '50.00', paid: '0', invoice_date: '2026-10-01', invoice_no: 'GAP' });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM books_journal WHERE source_kind=? AND source_id=?', ['ar', ar.id])).n), 0);
  const list = await items.listOpenItems(t.s, 'ar', { state: 'open' }, '2026-10-09');
  assert.equal(list.rows.some((r) => r.number === 'GAP'), true, 'the receivables tab reads field_ar even when nothing was posted');
  assert.equal(list.tie.books_cents, 0);
  await assert.rejects(() => backfill.repostFieldAr(t.s), /Start the ledger/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM books_journal WHERE project_id=?', [t.projectId])).n), 0, 'the refusal does not post');
  await q("UPDATE books_settings SET backfill_from='2020-01-01' WHERE project_id=?", [t.projectId]);
  const first = await t.b.post(`/books/settings?format=json&project=${t.projectId}`, { action: 'repost-ar' });
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(first.json().result.posted, 1);
  assert.equal(first.json().result.found, 1);
  const again = await backfill.repostFieldAr(t.s);
  assert.equal(again.found, 0);
  assert.equal(again.posted, 0);
  const after = await items.listOpenItems(t.s, 'ar', { state: 'open' }, '2026-10-09');
  assert.equal(after.tie.matched, true);
  assert.equal(after.tie.books_cents, 5000);
});
