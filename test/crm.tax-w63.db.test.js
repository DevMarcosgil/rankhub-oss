// test/crm.tax-w63.db.test.js - GHL parity W6.3 taxes, database. Run alone:
// TEST_DATABASE_URL=.../rankhub_test_w63 node --test test/crm.tax-w63.db.test.js
// No tax service is involved: every rate comes from the project's own tables. Names and figures are fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const pay = await import('../src/crm/payments.js');
const taxDb = await import('../src/crm/tax-db-w63.js');
const team = await import('../src/field/team.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (extra = '') => `/crm/payments?format=json&project=${projectId}${extra}`;
  const act = (payload) => b.post(url(), payload);
  const must = async (payload) => { const r = await act(payload); assert.equal(r.statusCode, 200, `${payload.action}: ${r.body.slice(0, 400)}`); return r.json().result; };
  const page = async (extra = '') => { const r = await b.get(url(extra)); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json(); };
  return { b, act, must, page, url, userId, workspaceId, projectId, scope: { workspaceId, projectId, userId } };
}
async function tenant(email = 'owner@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return client(userId, workspaceId, p.insertId);
}
async function member(t, email, permissions = null) {
  const r = await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, 'Morgan Member', hashPassword('longenough123'), 'member']);
  const userId = Number(r.insertId);
  if (permissions) { const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions }); await team.setUserRole(t.scope, { user_id: userId, role_id: role.id }); }
  return client(userId, t.workspaceId, t.projectId);
}
const BASE = ['jobs.view', 'money.view', 'money.edit', 'documents.view'];
const contact = async (t, extra = {}) => Number((await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, city, state, postal) VALUES (?,?,?,?,?,?,?)', [t.workspaceId, t.projectId, extra.name || 'Pat Customer', `${(extra.name || 'pat').toLowerCase().replace(/\W+/g, '')}@example.com`, extra.city || '', extra.state || '', extra.postal || ''])).insertId);
const doc = async (t, c, opts = {}) => (await pay.createDocument(t.scope, { kind: 'invoice', contact_id: c, title: 'Job', ...opts })).id;
const docRow = (id) => one('SELECT * FROM crm_documents WHERE id=?', [id]);
const setRate = (t, id, rate) => pay.updateDocument(t.scope, { document_id: id, title: 'Job', discount: '0', tax_rate: String(rate) });

// ---------- GHL-169: prices that include tax ----------
test('with prices including tax the total never moves and the tax line is the part inside it; a document keeps how it was made', async () => {
  const t = await tenant();
  const c = await contact(t);
  const before = await doc(t, c, { tax_options: '1' });
  assert.equal(Number((await docRow(before)).tax_inclusive), 0, 'the switch is off');
  const r = await t.must({ action: 'save-tax-options', tax_inclusive: '1' });
  assert.deepEqual(r, { tax_inclusive: 1, auto_tax: 0 });
  const inc = await doc(t, c, { tax_options: '1' });
  assert.equal(Number((await docRow(inc)).tax_inclusive), 1);
  await pay.addLine(t.scope, { document_id: inc, description: 'Repair', quantity: '1', unit_price: '106.00', taxable: '1' });
  await setRate(t, inc, 6);
  let d = await docRow(inc);
  assert.deepEqual([Number(d.subtotal_cents), Number(d.tax_cents), Number(d.total_cents)], [10600, 600, 10600]);
  // rounding: 10.00 at 6% holds 0.57 of tax
  await pay.addLine(t.scope, { document_id: inc, description: 'Part', quantity: '1', unit_price: '10.00', taxable: '1' });
  d = await docRow(inc);
  assert.deepEqual([Number(d.tax_cents), Number(d.total_cents)], [657, 11600]);
  // an exclusive document made earlier is untouched by the switch, and a system caller that does not ask for the options is exclusive too
  await pay.addLine(t.scope, { document_id: before, description: 'Repair', quantity: '1', unit_price: '100.00', taxable: '1' });
  await setRate(t, before, 6);
  assert.deepEqual([Number((await docRow(before)).tax_cents), Number((await docRow(before)).total_cents)], [600, 10600]);
  const system = await doc(t, c);
  assert.equal(Number((await docRow(system)).tax_inclusive), 0, 'no tax_options, no change');
  // the page shows it as included
  const view = await t.page(`&doc=${inc}`);
  assert.equal(Number(view.extra.doc.tax_inclusive), 1);
  const html = (await t.b.get(`/crm/payments?project=${t.projectId}&doc=${inc}`)).body;
  assert.match(html, /Includes tax/);
});
test('an included-tax invoice is posted to Books with the tax split out of the total', async () => {
  const t = await tenant();
  await t.must({ action: 'save-tax-options', tax_inclusive: '1' });
  const c = await contact(t);
  const id = await doc(t, c, { tax_options: '1' });
  await pay.addLine(t.scope, { document_id: id, description: 'Repair', quantity: '1', unit_price: '106.00', taxable: '1' });
  await setRate(t, id, 6);
  const books = await import('../src/books/hooks.js');
  const ledger = await import('../src/books/ledger.js');
  const { tx } = await import('../src/crm/store.js');
  const comp = await tx(async (db) => books.invoiceComposition(db, t.scope, await db.get('SELECT * FROM crm_documents WHERE id=?', [id]), { defaultIncome: 1, need: () => 2 }));
  const cents = comp.map((x) => [x.account_id, Number(x.cents)]).sort((a, b) => a[0] - b[0]);
  assert.deepEqual(cents, [[1, 10000], [2, 600]], 'income 100.00 plus tax payable 6.00 = the 106.00 total');
  void ledger;
});
test('estimate to invoice keeps the way the estimate was priced', async () => {
  const t = await tenant();
  await t.must({ action: 'save-tax-options', tax_inclusive: '1' });
  const c = await contact(t);
  const e = (await pay.createDocument(t.scope, { kind: 'estimate', contact_id: c, title: 'Bid', tax_options: '1' })).id;
  await pay.addLine(t.scope, { document_id: e, description: 'Roof', quantity: '1', unit_price: '212.00', taxable: '1' });
  await setRate(t, e, 6);
  await pay.finalize(t.scope, { document_id: e });
  const inv = await pay.convertEstimate(t.scope, { document_id: e });
  const d = await docRow(inv.id);
  assert.equal(Number(d.tax_inclusive), 1); assert.deepEqual([Number(d.tax_cents), Number(d.total_cents)], [1200, 21200]);
});

// ---------- D-A6-003: product tax categories ----------
test('a product category sets the line: exempt, its own rate, or the document rate; another project\'s category is refused', async () => {
  const t = await tenant();
  const labor = await t.must({ action: 'save-tax-category', name: 'Labor', kind: 'rate', rate: '3' });
  const exempt = await t.must({ action: 'save-tax-category', name: 'Exempt materials', kind: 'exempt' });
  const std = await t.must({ action: 'save-tax-category', name: 'Standard', kind: 'default' });
  assert.equal((await t.act({ action: 'save-tax-category', name: 'Labor', kind: 'rate', rate: '4' })).statusCode, 409, 'names are unique');
  assert.equal((await t.act({ action: 'save-tax-category', name: 'Bad', kind: 'rate', rate: '31' })).statusCode, 400);
  assert.equal((await t.act({ action: 'save-tax-category', name: 'Bad', kind: 'weird' })).statusCode, 400);
  const mk = async (name, cat) => (await t.must({ action: 'save-product', name, price: '100.00', unit: 'each', taxable: '1', tax_category_id: cat ? String(cat.id) : '' })).id;
  const [pl, pe, ps, pn] = [await mk('Labor hour', labor), await mk('Shingles', exempt), await mk('Fasteners', std), await mk('Plain', null)];
  const c = await contact(t);
  const id = await doc(t, c);
  for (const p of [pl, pe, ps, pn]) await pay.addLine(t.scope, { document_id: id, product_id: p, quantity: '1' });
  await setRate(t, id, 6);
  const lines = await q('SELECT product_id, taxable, tax_bp FROM crm_document_lines WHERE document_id=? ORDER BY position', [id]);
  assert.deepEqual(lines.map((l) => [Number(l.taxable), l.tax_bp == null ? null : Number(l.tax_bp)]), [[1, 300], [0, null], [1, null], [1, null]]);
  const d = await docRow(id);
  assert.equal(Number(d.tax_cents), 300 + 0 + 600 + 600, 'labor 3% + exempt 0 + standard 6% + plain 6%');
  assert.equal(Number(d.total_cents), 40000 + 1500);
  // a later category edit never changes a line already on a document
  await t.must({ action: 'save-tax-category', category_id: labor.id, name: 'Labor', kind: 'rate', rate: '5' });
  assert.equal(Number((await q('SELECT tax_bp FROM crm_document_lines WHERE document_id=? AND product_id=?', [id, pl]))[0].tax_bp), 300);
  // a category on the product list, edited off and on
  const edit = await t.must({ action: 'save-product', product_id: pl, name: 'Labor hour', price: '100.00', unit: 'each', taxable: '1' });
  assert.equal(Number((await one('SELECT tax_category_id FROM crm_products WHERE id=?', [edit.id])).tax_category_id), Number(labor.id), 'an edit that does not mention the category keeps it');
  await t.must({ action: 'save-product', product_id: pl, name: 'Labor hour', price: '100.00', unit: 'each', taxable: '1', tax_category_id: '' });
  assert.equal((await one('SELECT tax_category_id FROM crm_products WHERE id=?', [pl])).tax_category_id, null, 'blank clears it');
  // isolation
  const other = await tenant('other@example.com');
  assert.equal((await other.act({ action: 'save-product', name: 'Steal', price: '1.00', unit: 'each', tax_category_id: String(labor.id) })).statusCode, 404, "another workspace's category");
  await t.must({ action: 'save-tax-category', category_id: exempt.id, name: 'Exempt materials', kind: 'exempt', archived: '1' });
  assert.equal((await t.act({ action: 'save-product', name: 'Late', price: '1.00', unit: 'each', tax_category_id: String(exempt.id) })).statusCode, 404, 'an archived category is not offered');
});

// ---------- GHL-09: the project's own rate table, picked by address ----------
test('import a rate list, then a new document takes the rate of the customer\'s address; no match keeps the default; apply picks it again', async () => {
  const t = await tenant();
  await q('INSERT INTO crm_payment_settings (project_id, workspace_id, tax_rate_bp) VALUES (?,?,?)', [t.projectId, t.workspaceId, 600]);
  const bad = await t.act({ action: 'import-tax-locations', csv: 'state,zip,rate\nKY,40475,7\nKY,40000,99\n' });
  assert.equal(bad.statusCode, 400); assert.match(bad.body, /Line 3/);
  assert.equal((await taxDb.listLocations(t.scope)).length, 0, 'a bad line refuses the whole file');
  const good = await t.must({ action: 'import-tax-locations', csv: 'state,city,zip,rate,label\nKY,,,6,Kentucky\nKY,Lexington,,6.5,Lexington\nKY,,40475,7,Richmond\nTN,,,9.25,Tennessee\n' });
  assert.deepEqual(good, { added: 4, updated: 0 });
  assert.deepEqual(await t.must({ action: 'import-tax-locations', csv: 'state,rate\nTN,9.5\n' }), { added: 0, updated: 1 }, 'a place already there is updated, not doubled');
  assert.equal((await t.act({ action: 'save-tax-location', state: 'KY', city: 'Lexington', rate: '1' })).statusCode, 409, 'same place twice');
  const richmond = await contact(t, { name: 'R', state: 'KY', city: 'Richmond', postal: '40475' });
  const berea = await contact(t, { name: 'B', state: 'KY', city: 'Berea', postal: '40403' });
  const indiana = await contact(t, { name: 'I', state: 'IN', city: 'Gary', postal: '46402' });
  // switch off: nothing changes
  assert.equal((await docRow(await doc(t, richmond, { tax_options: '1' }))).tax_rate_bp, 600);
  await t.must({ action: 'save-tax-options', auto_tax: '1' });
  const a = await docRow(await doc(t, richmond, { tax_options: '1' }));
  assert.equal(a.tax_rate_bp, 700); assert.ok(a.tax_location_id);
  assert.equal((await docRow(await doc(t, berea, { tax_options: '1' }))).tax_rate_bp, 600, 'the state row');
  assert.equal((await docRow(await doc(t, indiana, { tax_options: '1' }))).tax_rate_bp, 600, 'no row for Indiana: the default rate, nothing guessed');
  assert.equal((await docRow(await doc(t, richmond, { tax_options: '1', tax_rate: '5' }))).tax_rate_bp, 500, 'a typed rate wins');
  assert.equal((await docRow(await doc(t, richmond))).tax_rate_bp, 600, 'a system caller that does not ask for the options is untouched');
  // the customer moves: pick again on the draft
  const d = await doc(t, berea, { tax_options: '1' });
  await q("UPDATE crm_contacts SET city='Lexington', postal='40507' WHERE id=?", [berea]);
  const r = await t.must({ action: 'apply-auto-tax', document_id: d });
  assert.equal(r.tax_rate_bp, 650);
  await t.must({ action: 'finalize', document_id: d }).catch(() => {});
  await q("UPDATE crm_documents SET status='issued' WHERE id=?", [d]);
  assert.equal((await t.act({ action: 'apply-auto-tax', document_id: d })).statusCode, 409, 'only a draft');
  const ind = await doc(t, indiana, { tax_options: '1' });
  assert.equal((await t.act({ action: 'apply-auto-tax', document_id: ind })).statusCode, 404, 'no matching row says so');
  await t.must({ action: 'save-tax-options', auto_tax: '0' });
  assert.equal((await t.act({ action: 'apply-auto-tax', document_id: await doc(t, richmond, { tax_options: '1' }) })).statusCode, 409, 'the switch is off');
});
test('the rate table is the project\'s own: another workspace or project cannot read, change or use it', async () => {
  const t = await tenant();
  const loc = await t.must({ action: 'save-tax-location', state: 'KY', rate: '6', label: 'Kentucky' });
  const other = await tenant('other@example.com');
  assert.equal((await other.act({ action: 'remove-tax-location', location_id: loc.id })).statusCode, 404);
  assert.equal(await one('SELECT id FROM crm_tax_locations WHERE id=?', [loc.id]) != null, true);
  assert.deepEqual(await taxDb.listLocations(other.scope), []);
  await other.must({ action: 'save-tax-options', auto_tax: '1' });
  const c = await contact(other, { state: 'KY', postal: '40475' });
  assert.equal((await docRow(await doc(other, c, { tax_options: '1' }))).tax_rate_bp, 0, "another workspace's table is not used");
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second', 'second.example']);
  assert.deepEqual(await taxDb.listLocations({ workspaceId: t.workspaceId, projectId: p2.insertId }), []);
  assert.equal((await t.must({ action: 'save-tax-location', state: 'KY', city: 'Berea', rate: '6.5' })).rate_bp, 650);
  assert.equal((await t.act({ action: 'save-tax-location', state: 'KY', zip: '4047', rate: '6' })).statusCode, 400, 'a ZIP is five digits');
  assert.equal((await t.act({ action: 'save-tax-location', rate: '6' })).statusCode, 400, 'a state or a ZIP');
  assert.equal((await t.act({ action: 'save-tax-location', state: 'KY', zip: '40475', rate: '35' })).statusCode, 400, 'above 30 percent');
});

// ---------- permissions ----------
test('the Taxes tab and its actions are deny by default for a granular role, open to pay.taxes, and owner or admin for a role with no pay key', async () => {
  const t = await tenant();
  const legacy = await member(t, 'legacy@example.com', BASE);
  const orders = await member(t, 'orders@example.com', [...BASE, 'pay.orders']);
  const taxes = await member(t, 'taxes@example.com', [...BASE, 'pay.taxes']);
  // the tab
  assert.equal((await legacy.b.get(legacy.url('&tab=taxes'))).statusCode, 200, 'a role with no pay key keeps seeing Payments');
  assert.equal((await orders.b.get(orders.url('&tab=taxes'))).statusCode, 403);
  assert.equal((await taxes.b.get(taxes.url('&tab=taxes'))).statusCode, 200);
  // the actions
  const body = { action: 'save-tax-category', name: 'Labor', kind: 'rate', rate: '3' };
  assert.equal((await legacy.act(body)).statusCode, 403, 'owner or admin only without a pay key');
  assert.equal((await orders.act(body)).statusCode, 403, 'a granular role without pay.taxes');
  assert.equal((await taxes.act(body)).statusCode, 200);
  assert.equal((await orders.act({ action: 'save-tax-options', tax_inclusive: '1' })).statusCode, 403);
  assert.equal((await taxes.act({ action: 'save-tax-options', tax_inclusive: '1' })).statusCode, 200);
  assert.equal((await legacy.act({ action: 'import-tax-locations', csv: 'state,rate\nKY,6' })).statusCode, 403);
  assert.equal((await taxes.act({ action: 'import-tax-locations', csv: 'state,rate\nKY,6' })).statusCode, 200);
  const view = await taxes.page('&tab=taxes');
  assert.equal(view.extra.taxCategories.length, 1); assert.equal(view.extra.taxLocations.length, 1);
});
