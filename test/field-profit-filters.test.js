// Job Profit: period filter (week / month / quarter / year / custom) on a chosen job date, advanced filters
// (type, rep, crew, lead source, company, profit band, price range), and KPI tiles that add up only the filtered jobs.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const fstore = await import('../src/field/store.js');

test('periodRange: weeks start Monday, months and quarters roll over the year', () => {
  const r = fstore.periodRange;
  assert.deepEqual(r('this_week', '2026-10-19'), { from: '2026-10-19', to: '2026-10-25' });
  assert.deepEqual(r('this_week', '2026-10-18'), { from: '2026-10-12', to: '2026-10-18' }, 'Sunday belongs to the week that started Monday');
  assert.deepEqual(r('last_week', '2026-10-19'), { from: '2026-10-12', to: '2026-10-18' });
  assert.deepEqual(r('this_month', '2026-02-10'), { from: '2026-02-01', to: '2026-02-28' });
  assert.deepEqual(r('last_month', '2026-01-15'), { from: '2025-12-01', to: '2025-12-31' });
  assert.deepEqual(r('this_quarter', '2026-10-19'), { from: '2026-10-01', to: '2026-12-31' });
  assert.deepEqual(r('last_quarter', '2026-02-10'), { from: '2025-10-01', to: '2025-12-31' });
  assert.deepEqual(r('ytd', '2026-10-19'), { from: '2026-01-01', to: '2026-10-19' });
  assert.deepEqual(r('last_year', '2026-10-19'), { from: '2025-01-01', to: '2025-12-31' });
  assert.deepEqual(r('custom', '2026-10-19', { from: '2026-03-01', to: null }), { from: '2026-03-01', to: null });
  assert.equal(r('', '2026-10-19'), null);
  assert.equal(r('bogus', '2026-10-19'), null);
});

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });

test('Job Profit filters narrow the rows and the KPI totals follow them', async () => {
  const email = 'profit-filters@example.com';
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: 'WS profit', plan: 'pro' });
  await setWorkspaceApps(workspaceId, ['field'], { source: 'owner' });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Jobs', 'profit-filters.example'])).insertId;
  const s = { workspaceId, projectId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const jan = await fstore.createJobTx(s, { customer_name: 'Jan Job', price: '1000.00', sales_rep: 'Alex', lead_source: 'Google' });
  const mar = await fstore.createJobTx(s, { customer_name: 'Mar Job', price: '3000.00', sales_rep: 'Blair', lead_source: 'Referral' });
  const nop = await fstore.createJobTx(s, { customer_name: 'No Price', sales_rep: 'Alex' });
  await q('UPDATE field_jobs SET date_received=? WHERE id=?', ['2026-01-10', jan.id]);
  await q('UPDATE field_jobs SET date_received=?, date_completed=? WHERE id=?', ['2026-03-05', '2026-04-02', mar.id]);
  await q('UPDATE field_jobs SET date_received=? WHERE id=?', ['2026-03-20', nop.id]);

  const codes = (rows) => rows.map((r) => r.customer_name).sort();
  let rep = await fstore.jobProfit(s, { period: 'custom', from: '2026-03-01', to: '2026-03-31' });
  assert.deepEqual(codes(rep.rows), ['Mar Job', 'No Price']);
  assert.equal(rep.totals.jobs, 2);
  assert.equal(rep.totals.price_cents, 300000, 'totals add up the filtered jobs only');
  rep = await fstore.jobProfit(s, { period: 'custom', from: '2026-04-01', to: '2026-04-30', date_field: 'date_completed' });
  assert.deepEqual(codes(rep.rows), ['Mar Job'], 'the period applies to the chosen date');
  rep = await fstore.jobProfit(s, { sales_rep: 'alex' });
  assert.deepEqual(codes(rep.rows), ['Jan Job', 'No Price']);
  rep = await fstore.jobProfit(s, { lead_source: 'Referral' });
  assert.deepEqual(codes(rep.rows), ['Mar Job']);
  rep = await fstore.jobProfit(s, { profit: 'needs_price' });
  assert.deepEqual(codes(rep.rows), ['No Price']);
  rep = await fstore.jobProfit(s, { min_price: '2000' });
  assert.deepEqual(codes(rep.rows), ['Mar Job']);
  rep = await fstore.jobProfit(s, { max_price: '2000' });
  assert.deepEqual(codes(rep.rows), ['Jan Job']);
  await assert.rejects(() => fstore.jobProfit(s, { period: 'custom', from: 'not-a-date' }), /From/);

  const page = await b.get(`/field/profit?project=${projectId}&period=custom&from=2026-03-01&to=2026-03-31`);
  assert.equal(page.statusCode, 200, page.body);
  assert.match(page.body, /data-profit-periods/);
  assert.match(page.body, /This quarter/);
  assert.match(page.body, /data-profit-range/);
  assert.match(page.body, /Mar Job/);
  assert.ok(!page.body.includes('Jan Job'), 'January job is filtered out of the page');
  assert.match(page.body, /name="lead_source"/);
});
