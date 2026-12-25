// test/books-alerts.test.js — Books › Alerts (src/books/alerts.js, migration 174): every check fires on a fixture and
// clears once the record is fixed (a through i), the one-click fixes work and are refused without their permission,
// a dismissed alert stays hidden until its amount changes, and the red count shows on Books Home and the Books nav.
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
const alerts = await import('../src/books/alerts.js');
const deposits = await import('../src/books/deposits.js');
const exclusions = await import('../src/books/exclusions.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const TODAY = '2026-10-08';
const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });
async function book(email, { live = true } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}`, plan: 'pro' });
  await setWorkspaceApps(workspaceId, ['field', 'books'], { source: 'owner' });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Book', `${email.split('@')[0]}.example`])).insertId;
  const s = { workspaceId, projectId, userId };
  await tx((db) => charts.seedChart(db, s, 'contractor'));
  if (live) await q("UPDATE books_settings SET backfill_from='2026-01-01' WHERE project_id=?", [projectId]);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const r = await b.post(`/field/board?format=json&project=${projectId}`, { action: 'create', customer_name: 'Ann Lee', price: '5000' });
  assert.equal(r.statusCode, 200, r.body);
  return { s, b, workspaceId, projectId, jobId: Number(r.json().result.id) };
}
const all = (t) => alerts.computeAlerts(t.s, { today: TODAY });
const find = async (t, key) => (await all(t)).alerts.find((a) => a.key === key) || null;
const rev = async (jobId) => Number((await one('SELECT revision FROM field_jobs WHERE id=?', [jobId])).revision);
const editLine = async (t, line, id, fields) => fstore.editLine(t.s, { line, id, revision: await rev(t.jobId), ...fields });
const liveOf = (pid, kind, id) => one('SELECT * FROM books_journal WHERE project_id=? AND source_kind=? AND source_id=? AND reversal_of_id=0 AND locked=0 ORDER BY id DESC LIMIT 1', [pid, kind, id]);

test('a: a Books vs Jobs difference is listed with its cause and a Repost fix; the one-click fix clears it', async () => {
  const t = await book('a@example.com');
  const cost = await fstore.addCost(t.s, { job_id: t.jobId, materials: '300', cost_date: '2026-04-02' });
  const e = await liveOf(t.projectId, 'cost', cost.id);
  await q('DELETE FROM books_journal_lines WHERE journal_id=?', [e.id]);
  await q('DELETE FROM books_journal WHERE id=?', [e.id]);
  const a = await find(t, `diff:cost:${cost.id}`);
  assert.ok(a, 'the deleted entry is an alert');
  assert.equal(a.check, 'a'); assert.equal(a.severity, 'high'); assert.equal(a.amount_cents, 30000);
  assert.match(a.what, /not posted to the ledger/);
  assert.match(a.href, new RegExp(`/field/job\\?project=${t.projectId}&job=${t.jobId}&tab=costing&edit=${cost.id}`));
  assert.equal(a.fix.action, 'repost');
  const page = await t.b.post(`/books/alerts?format=json&project=${t.projectId}`, { action: 'fix', key: a.key });
  assert.equal(page.statusCode, 200, page.body);
  assert.equal(page.json().result.fixed, true);
  assert.equal(await find(t, a.key), null);
  assert.equal((await recon.reconcile(t.s)).balanced, true);
});

test('b: the 2002 deck row is flagged (and its pre-start difference); "Change to 2026-09-21" posts it and clears both', async () => {
  const t = await book('b@example.com', { live: false });
  const ar = await fstore.addAr(t.s, { job_id: t.jobId, invoice_no: '26-89-Deck', amount: '2500', paid: '2500', invoice_date: '2002-09-21' });
  await q("UPDATE books_settings SET backfill_from='2026-01-01' WHERE project_id=?", [t.projectId]);
  const d = await find(t, `date:field_ar:${ar.id}:invoice_date`);
  assert.ok(d, 'out of range');
  assert.equal(d.check, 'b'); assert.equal(d.severity, 'high');
  assert.match(d.what, /2002-09-21 is before 2020-01-01/);
  assert.deepEqual([d.fix.action, d.fix.to], ['fix-year', '2026-09-21']);
  const diff = await find(t, `diff:ar:${ar.id}`);
  assert.equal(diff.severity, 'low');
  assert.match(diff.what, /before the back-fill start/);
  const r = await alerts.fixOne(t.s, { key: d.key });
  assert.equal(r.fixed, true);
  assert.equal((await liveOf(t.projectId, 'ar', ar.id)).entry_date.toISOString().slice(0, 10), '2026-09-21');
  assert.ok(await liveOf(t.projectId, 'ar_payment', ar.id), 'its payment posts too');
  assert.equal(await find(t, `diff:ar:${ar.id}`), null);
  assert.equal(await find(t, `diff:ar_payment:${ar.id}`), null);
  assert.equal((await recon.reconcile(t.s)).balanced, true);
  // A date more than 30 days ahead is flagged too; editing it clears it.
  const cost = await fstore.addCost(t.s, { job_id: t.jobId, materials: '100', cost_date: '2027-05-01' });
  assert.match((await find(t, `date:field_costs:${cost.id}:cost_date`)).what, /more than 30 days ahead/);
  await editLine(t, 'cost', cost.id, { cost_date: '2026-05-01' });
  assert.equal(await find(t, `date:field_costs:${cost.id}:cost_date`), null);
});

test('c: an entry on the import day is flagged; Re-date fixes it', async () => {
  const t = await book('c@example.com');
  const cost = await fstore.addCost(t.s, { job_id: t.jobId, materials: '1100', cost_date: '2026-06-24' });
  const e = await liveOf(t.projectId, 'cost', cost.id);
  await q("UPDATE books_journal SET entry_date='2026-10-03' WHERE id=?", [e.id]);
  const a = await find(t, `misdated:${e.id}`);
  assert.ok(a);
  assert.equal(a.check, 'c');
  assert.match(a.what, /Posted on 2026-10-03; its record says 2026-06-24/);
  await alerts.fixOne(t.s, { key: a.key });
  assert.equal(await find(t, a.key), null);
  assert.equal((await liveOf(t.projectId, 'cost', cost.id)).entry_date.toISOString().slice(0, 10), '2026-06-24');
});

test('d: a balance in Uncategorized Costs is listed; it clears when the cost is gone', async () => {
  const t = await book('d@example.com');
  const cost = await fstore.addCost(t.s, { job_id: t.jobId, materials: '300', cost_date: '2026-04-02' });
  const a = await find(t, 'uncat:uncategorized_costs');
  assert.ok(a);
  assert.equal(a.check, 'd'); assert.equal(a.severity, 'low'); assert.equal(Math.abs(a.amount_cents), 30000);
  assert.match(a.href, /\/books\/account\?/);
  await fstore.removeLine(t.s, { line: 'cost', id: cost.id });
  assert.equal(await find(t, 'uncat:uncategorized_costs'), null);
});

test('e: overpaid A/R, paid but not posted, and open A/R over 60 days each fire and clear', async () => {
  const t = await book('e@example.com');
  const over = await fstore.addAr(t.s, { job_id: t.jobId, amount: '1000', paid: '1200', invoice_date: '2026-09-01' });
  assert.equal((await find(t, `overpaid:ar:${over.id}`)).amount_cents, 20000);
  await editLine(t, 'ar', over.id, { paid: '1000' });
  assert.equal(await find(t, `overpaid:ar:${over.id}`), null);

  const paid = await fstore.addAr(t.s, { job_id: t.jobId, amount: '800', paid: '800', invoice_date: '2026-09-15' });
  const pe = await liveOf(t.projectId, 'ar_payment', paid.id);
  await q('DELETE FROM books_journal_lines WHERE journal_id=?', [pe.id]);
  await q('DELETE FROM books_journal WHERE id=?', [pe.id]);
  const pu = await find(t, `paid-unposted:${paid.id}`);
  assert.ok(pu, 'paid but not posted');
  assert.equal(pu.check, 'e'); assert.equal(pu.severity, 'high');
  await alerts.fixOne(t.s, { key: pu.key });
  assert.equal(await find(t, pu.key), null);

  const aged = await fstore.addAr(t.s, { job_id: t.jobId, amount: '900', invoice_date: '2026-07-01' });
  assert.match((await find(t, `aged:ar:${aged.id}`)).what, /over 60 days/);
  await editLine(t, 'ar', aged.id, { paid: '900' });
  assert.equal(await find(t, `aged:ar:${aged.id}`), null);
});

test('f: a payment in Undeposited Funds over 7 days is flagged until it is deposited (and never while payments go to the bank)', async () => {
  const t = await book('f@example.com');
  const ar = await fstore.addAr(t.s, { job_id: t.jobId, amount: '400', paid: '400', invoice_date: '2026-09-01' });
  const key = `undeposited:ar_payment:${ar.id}`;
  assert.ok(await find(t, key));
  await q('UPDATE books_settings SET payments_to_bank=1 WHERE project_id=?', [t.projectId]);
  assert.equal(await find(t, key), null, 'the check is off while payments go straight to the bank');
  await q('UPDATE books_settings SET payments_to_bank=0 WHERE project_id=?', [t.projectId]);
  await deposits.recordDeposit(t.s, { deposit_date: '2026-09-02', items: `ar_payment:${ar.id}` });
  assert.equal(await find(t, key), null);
});

test('g: a record removed from Books is listed with its reason until it is included again', async () => {
  const t = await book('g@example.com');
  const cost = await fstore.addCost(t.s, { job_id: t.jobId, materials: '250', cost_date: '2026-04-02' });
  const e = await liveOf(t.projectId, 'cost', cost.id);
  await exclusions.removeSource(t.s, { journal_id: e.id, reason: 'entered twice in the sheet' });
  const a = await find(t, `excluded:cost:${cost.id}`);
  assert.ok(a);
  assert.equal(a.check, 'g');
  assert.match(a.what, /Removed from Books: entered twice in the sheet/);
  assert.equal(await find(t, `diff:cost:${cost.id}`), null, 'not listed twice');
  await exclusions.includeAgain(t.s, { journal_id: e.id });
  assert.equal(await find(t, a.key), null);
});

test('h: a Paid job with $0 billed and a sold job losing money are flagged; billing and fixing the cost clear them', async () => {
  const t = await book('h@example.com');
  await q("UPDATE field_jobs SET status='Paid' WHERE id=?", [t.jobId]);
  assert.match((await find(t, `nobill:${t.jobId}`)).what, /Marked Paid with \$0 billed/);
  await fstore.addAr(t.s, { job_id: t.jobId, amount: '5000', paid: '5000', invoice_date: '2026-09-01' });
  assert.equal(await find(t, `nobill:${t.jobId}`), null);
  const cost = await fstore.addCost(t.s, { job_id: t.jobId, materials: '6000', cost_date: '2026-09-02' });
  assert.equal((await find(t, `negative:${t.jobId}`)).amount_cents, 100000);
  await editLine(t, 'cost', cost.id, { materials: '4000' });
  assert.equal(await find(t, `negative:${t.jobId}`), null);
});

test('i: two lines on one job with the same amount within 3 days look like a duplicate; changing one clears it', async () => {
  const t = await book('i@example.com');
  const c1 = await fstore.addCost(t.s, { job_id: t.jobId, materials: '300', cost_date: '2026-04-02' });
  const c2 = await fstore.addCost(t.s, { job_id: t.jobId, materials: '300', cost_date: '2026-04-04' });
  const c3 = await fstore.addCost(t.s, { job_id: t.jobId, materials: '300', cost_date: '2026-05-04' }); // a month later: not a duplicate
  const a = await find(t, `dup:field_costs:${c1.id}:${c2.id}`);
  assert.ok(a);
  assert.equal(a.check, 'i');
  assert.match(a.href, new RegExp(`edit=${c2.id}`));
  assert.equal((await all(t)).alerts.filter((x) => x.key.includes(`:${c3.id}`) && x.check === 'i').length, 0);
  await editLine(t, 'cost', c2.id, { materials: '310' });
  assert.equal(await find(t, a.key), null);
});

test('dismiss with a note sticks until the amount changes; Show again brings it back; the fix needs its permission', async () => {
  const t = await book('dismiss@example.com');
  const ar = await fstore.addAr(t.s, { job_id: t.jobId, amount: '900', invoice_date: '2026-07-01' });
  const key = `aged:ar:${ar.id}`;
  const noNote = await t.b.post(`/books/alerts?format=json&project=${t.projectId}`, { action: 'dismiss', key });
  assert.equal(noNote.statusCode, 400, 'a note is required');
  const d = await t.b.post(`/books/alerts?format=json&project=${t.projectId}`, { action: 'dismiss', key, note: 'customer pays monthly' });
  assert.equal(d.statusCode, 200, d.body);
  let r = await all(t);
  assert.equal(r.alerts.find((a) => a.key === key), undefined);
  assert.equal(r.dismissed.find((a) => a.key === key).dismissed_note, 'customer pays monthly');
  assert.ok(await one('SELECT id FROM books_alert_dismissals WHERE project_id=? AND alert_key=?', [t.projectId, key]));
  await editLine(t, 'ar', ar.id, { paid: '100' }); // the open amount changed: it is back
  r = await all(t);
  assert.ok(r.alerts.find((a) => a.key === key), 'back once the amount changed');
  await t.b.post(`/books/alerts?format=json&project=${t.projectId}`, { action: 'dismiss', key, note: 'ok' });
  assert.equal((await all(t)).alerts.find((a) => a.key === key), undefined);
  await t.b.post(`/books/alerts?format=json&project=${t.projectId}`, { action: 'undismiss', key });
  assert.ok((await all(t)).alerts.find((a) => a.key === key), 'Show again');

  // A bookkeeper with books.edit but not books.close sees the alert but may not run a repost fix.
  const cost = await fstore.addCost(t.s, { job_id: t.jobId, materials: '300', cost_date: '2026-04-02' });
  const e = await liveOf(t.projectId, 'cost', cost.id);
  await q('DELETE FROM books_journal_lines WHERE journal_id=?', [e.id]);
  await q('DELETE FROM books_journal WHERE id=?', [e.id]);
  const uid = (await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, 'bk@example.com', hashPassword('longenough123'), 'member'])).insertId;
  const role = (await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [t.workspaceId, 'Bookkeeper', JSON.stringify(['books.view', 'books.edit', 'money.view'])])).insertId;
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [t.workspaceId, uid, role]);
  const mb = createBrowser(app, { cookie: `rh_session=${session(uid, t.workspaceId)}` });
  const page = await mb.get(`/books/alerts?project=${t.projectId}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, new RegExp(`data-alert="diff:cost:${cost.id}"`));
  assert.doesNotMatch(page.body, new RegExp(`data-fix="diff:cost:${cost.id}"`), 'no one-click fix without books.close');
  const no = await mb.post(`/books/alerts?format=json&project=${t.projectId}`, { action: 'fix', key: `diff:cost:${cost.id}` });
  assert.equal(no.statusCode, 403, no.body);
});

test('badge: the open count shows on Books Home, the Alerts nav item and the Books app pill; none when clean', async () => {
  const t = await book('badge@example.com');
  const ar = await fstore.addAr(t.s, { job_id: t.jobId, amount: '1000', paid: '1200', invoice_date: '2026-09-30' });
  const n = await alerts.count(t.s);
  assert.ok(n > 0);
  const home = await t.b.get(`/books/home?project=${t.projectId}`);
  assert.equal(home.statusCode, 200);
  assert.match(home.body, new RegExp(`data-home-alerts="${n}"`));
  assert.match(home.body, new RegExp(`class="nav-badge" data-books-alerts="${n}"`), 'Alerts nav item and app pill');
  assert.equal(alerts.cachedCount(t.projectId), n);
  const page = await t.b.get(`/books/alerts?format=json&project=${t.projectId}`);
  assert.equal(page.json().kpis[0].value, n);

  // Clean book: no badge.
  await editLine(t, 'ar', ar.id, { paid: '1000' });
  await fstore.removeLine(t.s, { line: 'ar', id: ar.id });
  await q("UPDATE field_jobs SET status='Needs Bid' WHERE id=?", [t.jobId]);
  const left = await alerts.computeAlerts(t.s);
  const clean = await t.b.get(`/books/home?project=${t.projectId}`);
  assert.match(clean.body, new RegExp(`data-home-alerts="${left.count}"`));
  if (left.count === 0) assert.doesNotMatch(clean.body, /data-books-alerts=/, JSON.stringify(left.alerts));
});
