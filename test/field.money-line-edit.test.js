// test/field.money-line-edit.test.js — Edit on a job's A/R, Job Costing and A/P lines (Books Alerts, 2026-10-08):
// the change lands with a Job Log line, the job's revision guards it (and a line changed since the page was opened is a
// 409), the Roofing Books outbox is marked, Books restates the entry, and only money.edit may do it. The deck case: a
// paid A/R line dated 2002 (before the back-fill start, so never posted) edited to 2026-09-21 posts the line and its
// payment on that date and Books vs Jobs balances.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { tx } = await import('../src/crm/store.js');
const fstore = await import('../src/field/store.js');
const charts = await import('../src/books/charts.js');
const recon = await import('../src/books/reconcile.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });
const day = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
// A book whose ledger is live from 2026-01-01 (live: false leaves it off, so lines added now never post).
async function book(email, { live = true } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}`, plan: 'pro' });
  await setWorkspaceApps(workspaceId, ['field', 'books'], { source: 'owner' });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Book', `${email.split('@')[0]}.example`])).insertId;
  const s = { workspaceId, projectId, userId };
  await tx((db) => charts.seedChart(db, s, 'contractor'));
  if (live) await q("UPDATE books_settings SET backfill_from='2026-01-01' WHERE project_id=?", [projectId]);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const r = await b.post(`/field/board?format=json&project=${projectId}`, { action: 'create', customer_name: 'Deck Owner', price: '5000' });
  assert.equal(r.statusCode, 200, r.body);
  return { s, b, workspaceId, projectId, jobId: Number(r.json().result.id) };
}
const rev = async (jobId) => Number((await one('SELECT revision FROM field_jobs WHERE id=?', [jobId])).revision);
const live = (pid, kind, id) => one('SELECT * FROM books_journal WHERE project_id=? AND source_kind=? AND source_id=? AND reversal_of_id=0 AND locked=0 ORDER BY id DESC LIMIT 1', [pid, kind, id]);
const edit = (t, body) => t.b.post(`/field/job?format=json&project=${t.projectId}`, { action: 'edit-line', job_id: String(t.jobId), ...body });

test('the deck row: a paid A/R line dated 2002 (never posted) edited to 2026-09-21 posts the line and its payment; Books vs Jobs balances', async () => {
  const t = await book('deck@example.com', { live: false });
  const ar = await fstore.addAr(t.s, { job_id: t.jobId, invoice_no: '26-89-Deck', amount: '2500', paid: '2500', invoice_date: '2002-09-21' });
  await q("UPDATE books_settings SET backfill_from='2026-01-01' WHERE project_id=?", [t.projectId]); // the book starts after the row was entered
  assert.equal(await live(t.projectId, 'ar', ar.id), null, 'dated before the start: the back-fill never posted it');
  let r = await recon.reconcile(t.s);
  assert.equal(r.balanced, false);
  assert.ok(r.differences.every((d) => d.pre_start), JSON.stringify(r.differences));

  const res = await edit(t, { line: 'ar', id: String(ar.id), revision: String(await rev(t.jobId)), invoice_date: '2026-09-21' });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(day((await one('SELECT invoice_date FROM field_ar WHERE id=?', [ar.id])).invoice_date), '2026-09-21');
  const a = await live(t.projectId, 'ar', ar.id); const p = await live(t.projectId, 'ar_payment', ar.id);
  assert.ok(a && p, 'the A/R line and its payment both post');
  assert.equal(day(a.entry_date), '2026-09-21');
  assert.equal(day(p.entry_date), '2026-09-21', 'the payment posts on the same date');
  r = await recon.reconcile(t.s);
  assert.equal(r.balanced, true, JSON.stringify(r.measures));
  const log = await one("SELECT said FROM field_log WHERE job_id=? AND said LIKE 'Edited A/R line%' ORDER BY id DESC LIMIT 1", [t.jobId]);
  assert.match(log.said, /Invoice Date 2002-09-21 → 2026-09-21/);
});

test('editing a posted A/R line restates it: the old entry is reversed, the new amount and date post, reconcile stays balanced', async () => {
  const t = await book('ar@example.com');
  const ar = await fstore.addAr(t.s, { job_id: t.jobId, amount: '1000', paid: '400', invoice_date: '2026-04-01' });
  const first = await live(t.projectId, 'ar', ar.id);
  const res = await edit(t, { line: 'ar', id: String(ar.id), revision: String(await rev(t.jobId)), amount: '1200', paid: '600', invoice_no: 'INV-9' });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json().result.changes, ['Invoice # (blank) → INV-9', 'Amount $1,000.00 → $1,200.00', 'Paid $400.00 → $600.00']);
  assert.equal(Number((await one('SELECT locked FROM books_journal WHERE id=?', [first.id])).locked), 1, 'the old entry is reversed');
  const now = await live(t.projectId, 'ar', ar.id);
  assert.notEqual(now.id, first.id);
  assert.equal(Number((await one("SELECT SUM(debit_cents) AS d FROM books_journal_lines WHERE journal_id=?", [now.id])).d), 120000);
  assert.equal((await recon.reconcile(t.s)).balanced, true);
  // Nothing changed: no new entry, no log line, the revision stays.
  const r0 = await rev(t.jobId);
  const same = await edit(t, { line: 'ar', id: String(ar.id), revision: String(r0), amount: '1,200.00' });
  assert.equal(same.json().result.changed, false);
  assert.equal(await rev(t.jobId), r0);
});

test('edit a Job Costing line and an A/P bill (paid): Books restates both, the bill payment follows its new date', async () => {
  const t = await book('cost@example.com');
  const cost = await fstore.addCost(t.s, { job_id: t.jobId, materials: '300', sub_labor: '200', cost_date: '2026-04-02' });
  let res = await edit(t, { line: 'cost', id: String(cost.id), revision: String(await rev(t.jobId)), materials: '350', materials_text: 'shingles', cost_date: '2026-04-05' });
  assert.equal(res.statusCode, 200, res.body);
  const ce = await live(t.projectId, 'cost', cost.id);
  assert.equal(day(ce.entry_date), '2026-04-05');
  assert.equal(Number((await one('SELECT SUM(debit_cents) AS d FROM books_journal_lines WHERE journal_id=?', [ce.id])).d), 55000);

  const ap = await fstore.addAp(t.s, { job_id: t.jobId, supplier: 'ABC Supply', amount: '150', invoice_date: '2026-04-03' });
  await fstore.markApPaid(t.s, { id: ap.id, paid_at: '2026-04-10' });
  res = await edit(t, { line: 'ap', id: String(ap.id), revision: String(await rev(t.jobId)), amount: '175', paid: '175', paid_at: '2026-04-12', supplier: 'XYZ Lumber' });
  assert.equal(res.statusCode, 200, res.body);
  const row = await one('SELECT * FROM field_ap WHERE id=?', [ap.id]);
  assert.equal(row.supplier, 'XYZ Lumber');
  assert.equal(Number(row.amount_cents), 17500);
  assert.equal(day((await live(t.projectId, 'bill_payment', ap.id)).entry_date), '2026-04-12');
  assert.equal(Number((await one("SELECT SUM(debit_cents) AS d FROM books_journal_lines WHERE journal_id=? AND basis='accrual'", [(await live(t.projectId, 'bill', ap.id)).id])).d), 17500);
  assert.equal((await recon.reconcile(t.s)).balanced, true, JSON.stringify((await recon.reconcile(t.s)).differences));
  // A paid amount with no paid date is refused.
  const bad = await edit(t, { line: 'ap', id: String(ap.id), revision: String(await rev(t.jobId)), paid_at: '' });
  assert.equal(bad.statusCode, 400, bad.body);
});

test('revision conflict: a stale job revision or a line changed since the page opened is a 409 and nothing changes', async () => {
  const t = await book('rev@example.com');
  const ar = await fstore.addAr(t.s, { job_id: t.jobId, amount: '1000', invoice_date: '2026-04-01' });
  const r0 = await rev(t.jobId);
  const page = await t.b.get(`/field/job?project=${t.projectId}&job=${t.jobId}&tab=ar&edit=${ar.id}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /data-edit-form="ar"/);
  const lineRev = page.body.match(/name="line_rev" value="([^"]+)"/)[1];
  assert.equal(lineRev, fstore.lineRev('ar', await one('SELECT * FROM field_ar WHERE id=?', [ar.id])));
  assert.match(page.body, /data-edit-line="\d+"/, 'every line has an Edit link');

  const stale = await edit(t, { line: 'ar', id: String(ar.id), revision: String(r0 - 1), amount: '1100' });
  assert.equal(stale.statusCode, 409, stale.body);
  const none = await edit(t, { line: 'ar', id: String(ar.id), amount: '1100' });
  assert.equal(none.statusCode, 409, 'no revision at all is refused too');
  await q('UPDATE field_ar SET amount_cents=105000 WHERE id=?', [ar.id]); // a sheet pull changed the line
  const changed = await edit(t, { line: 'ar', id: String(ar.id), revision: String(r0), line_rev: lineRev, amount: '1100' });
  assert.equal(changed.statusCode, 409, changed.body);
  assert.equal(Number((await one('SELECT amount_cents FROM field_ar WHERE id=?', [ar.id])).amount_cents), 105000);
  const good = await edit(t, { line: 'ar', id: String(ar.id), revision: String(r0), amount: '1100' });
  assert.equal(good.statusCode, 200, good.body);
  assert.equal(await rev(t.jobId), r0 + 1, 'an edit bumps the job revision');
});

test('the sheet outbox is marked: a cost edit lists the changed sheet fields, an A/R edit is queued too', async () => {
  const t = await book('sheet@example.com');
  await q('INSERT INTO field_sync_settings (workspace_id, project_id, enabled) VALUES (?,?,1)', [t.workspaceId, t.projectId]);
  const cost = await fstore.addCost(t.s, { job_id: t.jobId, materials: '300', cost_date: '2026-04-02', source: 'sheet' }); // came from the sheet: nothing queued
  assert.equal(await one('SELECT id FROM field_sync_outbox WHERE project_id=? AND entity=? AND entity_id=?', [t.projectId, 'cost', cost.id]), null);
  let res = await edit(t, { line: 'cost', id: String(cost.id), revision: String(await rev(t.jobId)), materials: '320' });
  assert.equal(res.statusCode, 200, res.body);
  res = await edit(t, { line: 'cost', id: String(cost.id), revision: String(await rev(t.jobId)), cost_date: '2026-04-03' });
  assert.equal(res.statusCode, 200, res.body);
  const ob = await one("SELECT * FROM field_sync_outbox WHERE project_id=? AND entity='cost' AND entity_id=? AND state='pending'", [t.projectId, cost.id]);
  assert.ok(ob, 'queued');
  assert.deepEqual(JSON.parse(ob.payload).edit.sort(), ['cost_date', 'materials'], 'both edits fold into one pending row');
  const ar = await fstore.addAr(t.s, { job_id: t.jobId, amount: '900', invoice_date: '2026-04-01', source: 'sheet' });
  res = await edit(t, { line: 'ar', id: String(ar.id), revision: String(await rev(t.jobId)), invoice_date: '2026-04-02' });
  assert.equal(res.statusCode, 200, res.body);
  assert.ok(await one("SELECT id FROM field_sync_outbox WHERE project_id=? AND entity='ar' AND entity_id=? AND state='pending'", [t.projectId, ar.id]));
});

test('permissions: only money.edit may edit a line; a line on another job is a 404', async () => {
  const t = await book('perm@example.com');
  const ar = await fstore.addAr(t.s, { job_id: t.jobId, amount: '1000', invoice_date: '2026-04-01' });
  const uid = (await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, 'crew@example.com', hashPassword('longenough123'), 'member'])).insertId;
  const role = (await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [t.workspaceId, 'Office', JSON.stringify(['jobs.view', 'jobs.edit', 'money.view'])])).insertId;
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [t.workspaceId, uid, role]);
  const mb = createBrowser(app, { cookie: `rh_session=${session(uid, t.workspaceId)}` });
  const no = await mb.post(`/field/job?format=json&project=${t.projectId}`, { action: 'edit-line', job_id: String(t.jobId), line: 'ar', id: String(ar.id), revision: String(await rev(t.jobId)), amount: '1' });
  assert.equal(no.statusCode, 403, no.body);
  const page = await mb.get(`/field/job?project=${t.projectId}&job=${t.jobId}&tab=ar&edit=${ar.id}`);
  assert.doesNotMatch(page.body, /data-edit-form=|data-edit-line=/, 'no Edit link or form without money.edit');
  assert.equal(Number((await one('SELECT amount_cents FROM field_ar WHERE id=?', [ar.id])).amount_cents), 100000);
  const other = await t.b.post(`/field/board?format=json&project=${t.projectId}`, { action: 'create', customer_name: 'Other Job' });
  const wrong = await t.b.post(`/field/job?format=json&project=${t.projectId}`, { action: 'edit-line', job_id: String(other.json().result.id), line: 'ar', id: String(ar.id), revision: '0', amount: '1' });
  assert.equal(wrong.statusCode, 404, wrong.body);
});
