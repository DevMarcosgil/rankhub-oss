// test/books-reconcile.test.js — Books vs Jobs: a job with A/R, a payment, costs and a bill reconciles to 0; a journal
// entry deleted by hand shows the difference and "Repost differences" brings it back (twice is harmless); a row dated
// before the back-fill start names the "posted before the back-fill start" cause and is left alone by the repost.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { tx, createContactTx } = await import('../src/crm/store.js');
const pay = await import('../src/crm/payments.js');
const fstore = await import('../src/field/store.js');
const charts = await import('../src/books/charts.js');
const recon = await import('../src/books/reconcile.js');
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
  return { s, b, projectId, jobId: Number(r.json().result.id) };
}
async function money(t) {
  const ar = await fstore.addAr(t.s, { job_id: t.jobId, amount: '1000', paid: '400', invoice_date: '2026-04-01' });
  const cost = await fstore.addCost(t.s, { job_id: t.jobId, materials: '300', sub_labor: '200', cost_date: '2026-04-02' });
  const ap = await fstore.addAp(t.s, { job_id: t.jobId, supplier: 'ABC Supply', amount: '150', invoice_date: '2026-04-03' });
  const exp = await tx((db) => fstore.insertCompanyExpense(db, t.s, { supplier: 'Verizon', amount: '85.50', invoice_date: '2026-04-04' }));
  return { ar, cost, ap, exp };
}
const measure = (r, key) => r.measures.find((m) => m.key === key);

test('a job with A/R, a payment, costs and a bill reconciles to 0 (per job and in total)', async () => {
  const t = await book('bal@example.com');
  await money(t);
  const r = await recon.reconcile(t.s);
  assert.equal(r.balanced, true, JSON.stringify(r.measures));
  assert.equal(r.verdict, 'Balanced');
  assert.deepEqual(r.measures.map((m) => [m.key, m.jobs, m.books, m.diff]), [['billed', 100000, 100000, 0], ['collected', 40000, 40000, 0], ['costs', 50000, 50000, 0], ['bills', 15000, 15000, 0], ['company', 8550, 8550, 0]]);
  const job = r.per_job.find((j) => j.job_id === t.jobId);
  assert.equal(job.verdict, 'Balanced');
  assert.equal(r.differences.length, 0);
  const page = await t.b.get(`/books/reconcile?format=json&project=${t.projectId}`);
  assert.equal(page.statusCode, 200, page.body);
  assert.equal(page.json().kpis[0].value, 'Balanced');
  const home = await t.b.get(`/books/home?project=${t.projectId}`);
  assert.match(home.body, /Balanced with Jobs/);
});

test('a journal entry deleted by hand shows the difference; Repost differences brings it back to 0, twice is harmless', async () => {
  const t = await book('repost@example.com');
  const m = await money(t);
  const entry = await one("SELECT id FROM books_journal WHERE project_id=? AND source_kind='cost' AND source_id=?", [t.projectId, m.cost.id]);
  await q('DELETE FROM books_journal_lines WHERE journal_id=?', [entry.id]);
  await q('DELETE FROM books_journal WHERE id=?', [entry.id]);
  let r = await recon.reconcile(t.s);
  assert.equal(r.balanced, false);
  assert.equal(measure(r, 'costs').diff, -50000);
  assert.equal(measure(r, 'costs').verdict, 'Off by $500.00');
  assert.equal(r.per_job.find((j) => j.job_id === t.jobId).verdict, 'Off by $500.00');
  assert.match(r.differences[0].why, /not posted to the ledger/);
  assert.equal(r.repostable, 1);

  const home = await t.b.get(`/books/home?project=${t.projectId}`);
  assert.match(home.body, /Off by \$500\.00 vs Jobs/);

  const p = await t.b.post(`/books/reconcile?format=json&project=${t.projectId}`, { action: 'repost-differences' });
  assert.equal(p.statusCode, 200, p.body);
  assert.equal(p.json().result.reposted, 1);
  r = await recon.reconcile(t.s);
  assert.equal(r.balanced, true, JSON.stringify(r.measures));
  const n0 = Number((await one('SELECT COUNT(*) AS n FROM books_journal WHERE project_id=?', [t.projectId])).n);
  const again = await recon.repost(t.s);
  assert.equal(again.reposted, 0);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM books_journal WHERE project_id=?', [t.projectId])).n), n0, 'a second repost posts nothing');
});

test('a Repost needs books.close: a member (books.edit only) is refused 403 and nothing posts', async () => {
  const t = await book('perm@example.com');
  const m = await money(t);
  const entry = await one("SELECT id FROM books_journal WHERE project_id=? AND source_kind='cost' AND source_id=?", [t.projectId, m.cost.id]);
  await q('DELETE FROM books_journal_lines WHERE journal_id=?', [entry.id]);
  await q('DELETE FROM books_journal WHERE id=?', [entry.id]);
  const id = (await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.s.workspaceId, 'mem@example.com', hashPassword('longenough123'), 'member'])).insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(id, t.s.workspaceId)}` });
  const p = await b.post(`/books/reconcile?format=json&project=${t.projectId}`, { action: 'repost-differences' });
  assert.equal(p.statusCode, 403, p.body);
  assert.equal((await recon.reconcile(t.s)).balanced, false, 'still off');
});

test('a row dated before the back-fill start names the "posted before the back-fill start" cause and the repost leaves it alone', async () => {
  const t = await book('pre@example.com');
  await money(t);
  const old = await fstore.addAr(t.s, { job_id: t.jobId, amount: '2950', paid: '2950', invoice_date: '2002-09-21' });
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM books_journal WHERE project_id=? AND source_kind='ar' AND source_id=?", [t.projectId, old.id])).n), 1, 'the live hook posts it');
  // Put the ledger in the back-filled state: the back-fill never posted this one.
  const e = await q("SELECT id FROM books_journal WHERE project_id=? AND source_kind IN ('ar','ar_payment') AND source_id=?", [t.projectId, old.id]);
  for (const x of e) { await q('DELETE FROM books_journal_lines WHERE journal_id=?', [x.id]); await q('DELETE FROM books_journal WHERE id=?', [x.id]); }
  const r = await recon.reconcile(t.s);
  assert.equal(r.balanced, false);
  assert.equal(measure(r, 'billed').diff, -295000);
  assert.equal(measure(r, 'collected').diff, -295000);
  assert.ok(r.differences.every((d) => d.pre_start), 'both the A/R line and its payment are pre-start');
  assert.match(r.differences[0].why, /posted before the back-fill start/);
  assert.match(measure(r, 'billed').why.join(' '), /posted before the back-fill start/);
  assert.match(r.per_job.find((j) => j.job_id === t.jobId).why.join(' '), /posted before the back-fill start/);
  assert.equal(r.repostable, 0);
  const p = await recon.repost(t.s);
  assert.equal(p.reposted, 0);
  assert.equal(p.skipped_before_start, 2);
  assert.equal(measure(await recon.reconcile(t.s), 'billed').diff, -295000, 'still off, by design, with its cause');
});

test('a CRM invoice that is not a Jobs A/R line is a Books-only difference with its cause', async () => {
  const t = await book('crm@example.com');
  await money(t);
  const contact = await createContactTx(t.s, { name: 'Bob Roe' });
  const d = await pay.createDocument(t.s, { kind: 'invoice', contact_id: contact.id });
  await pay.addLine(t.s, { document_id: d.id, description: 'Roof', quantity: '1', unit_price: '1035' });
  await q('UPDATE crm_documents SET issue_date=? WHERE id=?', ['2026-05-01', d.id]);
  await tx(async (db) => pay.recompute(db, await db.get('SELECT * FROM crm_documents WHERE id=?', [d.id])));
  await pay.finalize(t.s, { document_id: d.id });
  const r = await recon.reconcile(t.s);
  assert.equal(measure(r, 'billed').diff, 103500);
  assert.equal(measure(r, 'billed').verdict, 'Off by $1,035.00');
  assert.match(measure(r, 'billed').why.join(' '), /an invoice from Invoices & Estimates/);
  assert.equal(r.repostable, 0, 'nothing a repost can fix: the entry is right, the Jobs side has no such line');
});
