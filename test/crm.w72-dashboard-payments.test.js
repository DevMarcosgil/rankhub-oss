// GHL parity W7.2 (D-A1-088, database): the "Invoices and payments" Dashboard widget. Flag CRM_DASHBOARD_PAYMENTS is set for this
// file before the app loads (the widget catalogue reads the flag at start-up); test/crm.w72-dashboard-payments-off.test.js covers
// the flag off. Money follows money.view everywhere (kpis, table, sort order, JSON); assigned-only logins see their own invoices.
process.env.CRM_DASHBOARD_PAYMENTS = '1';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`])).insertId);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (extra = '') => `/crm/dashboard?format=json&project=${projectId}${extra}`;
  const dash = async () => {
    const add = await b.post(url(), { action: 'add-widget', widget: 'payments_activity' });
    assert.equal(add.statusCode, 200, add.body);
    const r = await b.get(url());
    assert.equal(r.statusCode, 200, r.body);
    return r.json().extra.sections.find((s) => s.key === 'payments_activity');
  };
  return { workspaceId, projectId, userId, b, url, dash, scope: { workspaceId, projectId, userId } };
}
async function contact(t, name, owner = null) {
  return Number((await q("INSERT INTO crm_contacts (workspace_id, project_id, name, source, owner_id) VALUES (?,?,?,'manual',?)", [t.workspaceId, t.projectId, name, owner])).insertId);
}
// status: issued | partial | paid | draft. total and paid in cents.
async function invoice(t, contactId, { status = 'issued', total = 10000, paid = 0 } = {}) {
  const n = randomUUID().slice(0, 8);
  return Number((await q(`INSERT INTO crm_documents (workspace_id, project_id, kind, number, status, contact_id, total_cents, subtotal_cents, paid_cents, issue_date, public_token)
    VALUES (?,?,'invoice',?,?,?,?,?,?,CURDATE(),?)`, [t.workspaceId, t.projectId, `INV-${n}`, status, contactId, total, total, paid, randomBytes(16).toString('hex')])).insertId);
}
const pay = (t, docId, method, cents, reversalOf = null) => q(`INSERT INTO crm_manual_payments (workspace_id, project_id, document_id, amount_cents, method, received_on, request_key, reversal_of)
  VALUES (?,?,?,?,?,CURDATE(),?,?)`, [t.workspaceId, t.projectId, docId, cents, method, randomUUID(), reversalOf]);
const val = (sec, label) => sec.kpis.find((k) => k.label === label);

test('D-A1-088: the widget counts invoices and payments, net of reversals, with money for the owner', async () => {
  const t = await tenant('w72pay@example.com');
  const c = await contact(t, 'Ann');
  const d1 = await invoice(t, c, { status: 'issued', total: 10000, paid: 4000 });
  await invoice(t, c, { status: 'draft', total: 90000 }); // a draft is not owed and not issued
  await invoice(t, c, { status: 'paid', total: 5000, paid: 5000 });
  const cash = Number((await pay(t, d1, 'cash', 4000)).insertId);
  await pay(t, d1, 'cash', -1000, cash);             // a reversal is a negative row
  await pay(t, d1, 'card', 1000);
  const sec = await t.dash();
  assert.equal(val(sec, 'Invoices awaiting payment').value, 1);
  assert.equal(val(sec, 'Invoices awaiting payment').sub, '$60.00 owed now');
  assert.equal(val(sec, 'Invoices issued').value, 2);
  assert.equal(val(sec, 'Invoices issued').sub, '$150.00 billed in the window');
  assert.equal(val(sec, 'Payments received').value, 2, 'the reversal is not a payment');
  assert.equal(val(sec, 'Payments received').sub, '$40.00 net, 1 reversed');
  const rows = sec.tables[0].rows;
  assert.deepEqual(rows.map((r) => r.method), ['cash', 'card'], 'biggest net amount first');
  assert.equal(rows[0].value, '$30.00');
  assert.equal(rows[0].reversals, 1);
});

test('D-A1-088: a login without money.view sees counts only: no amount in kpis, columns, rows or sort order', async () => {
  const t = await tenant('w72pay-nomoney@example.com');
  const id = Number((await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'nomoney88@example.com', 'Nora', hashPassword('longenough123'), 'member'])).insertId);
  const scope = t.scope;
  const role = await team.createRole(scope, { name: 'Counts only', permissions: ['jobs.view'] });
  await team.setUserRole(scope, { user_id: id, role_id: role.id });
  const c = await contact(t, 'Ben');
  const d = await invoice(t, c, { total: 20000 });
  await pay(t, d, 'zelle', 9000);
  await pay(t, d, 'cash', 1000);
  const viewer = createBrowser(app, { cookie: `rh_session=${session(id, t.workspaceId)}` });
  assert.equal((await viewer.post(t.url(), { action: 'add-widget', widget: 'payments_activity' })).statusCode, 200);
  const r = await viewer.get(t.url());
  assert.equal(r.statusCode, 200, r.body);
  const sec = r.json().extra.sections.find((s) => s.key === 'payments_activity');
  const text = JSON.stringify(sec);
  assert.doesNotMatch(text, /\$/, 'no amount of any kind');
  assert.equal(val(sec, 'Payments received').value, 2);
  assert.equal(val(sec, 'Invoices awaiting payment').value, 1);
  assert.equal(sec.tables[0].columns.some((col) => col.key === 'value'), false);
  assert.deepEqual(sec.tables[0].rows.map((x) => x.method), ['cash', 'zelle'], 'sorted by name, not by amount');
});

test('D-A1-088: an assigned-only login sees only the invoices and payments of its own contacts', async () => {
  const t = await tenant('w72pay-rep@example.com');
  const id = Number((await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'rep88@example.com', 'Riley Rep', hashPassword('longenough123'), 'member'])).insertId);
  const role = await team.createRole(t.scope, { name: 'Rep', permissions: ['jobs.view', 'money.view', 'crm.assigned_only'] }); // money.view so the amounts show and the scope is what is tested
  await team.setUserRole(t.scope, { user_id: id, role_id: role.id });
  const mine = await invoice(t, await contact(t, 'Mine', id), { total: 10000 });
  const theirs = await invoice(t, await contact(t, 'Theirs', t.userId), { total: 30000 });
  await pay(t, mine, 'check', 2500);
  await pay(t, theirs, 'check', 7000);
  const rep = createBrowser(app, { cookie: `rh_session=${session(id, t.workspaceId)}` });
  assert.equal((await rep.post(t.url(), { action: 'add-widget', widget: 'payments_activity' })).statusCode, 200);
  const sec = (await rep.get(t.url())).json().extra.sections.find((s) => s.key === 'payments_activity');
  assert.equal(val(sec, 'Invoices awaiting payment').value, 1, 'only its own invoice');
  assert.equal(val(sec, 'Payments received').value, 1);
  assert.equal(val(sec, 'Payments received').sub, '$25.00 net, 0 reversed');
  const owner = await t.dash();
  assert.equal(val(owner, 'Invoices awaiting payment').value, 2);
  assert.equal(val(owner, 'Payments received').value, 2);
});

test('D-A1-088: another workspace sees none of these invoices or payments', async () => {
  const a = await tenant('w72pay-a@example.com');
  const d = await invoice(a, await contact(a, 'Cara'), { total: 12345 });
  await pay(a, d, 'cash', 500);
  const b = await tenant('w72pay-b@example.com');
  const sec = await b.dash();
  assert.equal(val(sec, 'Invoices awaiting payment').value, 0);
  assert.equal(val(sec, 'Payments received').value, 0);
  assert.equal(sec.tables[0].rows.length, 0);
});
