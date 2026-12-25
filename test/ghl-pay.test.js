// GHL parity lane 6 (migrations 272-273), Payments native parts, against a real database:
//   catalog prices on lines, coupon codes (totals, tax order, expiry, limits, products, estimate -> invoice),
//   gift card balances (redeem, overdraw, replay, reversal, races), recurring invoice schedules, workspace isolation.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const pay = await import('../src/crm/payments.js');
const sched = await import('../src/crm/recurring-invoices.js');
const { businessDay } = await import('../src/field/store.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return member({ workspaceId, userId, projectId: p.insertId });
}
function member({ workspaceId, userId, projectId }) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, b, read, act, must, scope: { workspaceId, projectId, userId } };
}
async function addUser(t, role, email) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), role]);
  return member({ workspaceId: t.workspaceId, userId: r.insertId, projectId: t.projectId });
}
const ymd = (v) => String(v instanceof Date ? v.toISOString() : v).slice(0, 10);
const shiftDay = (n) => { const d = new Date(`${businessDay().date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

// A draft invoice for a contact with the given lines: [description, price, taxable, productId?].
async function draft(t, contactId, lines, kind = 'invoice') {
  const doc = await t.must('payments', { action: 'create-document', kind, contact_id: contactId, title: 'Job', ...(kind === 'invoice' ? { due_date: '2026-12-31' } : {}) });
  for (const [description, price, taxable = '1', product_id] of lines) {
    await t.must('payments', { action: 'add-line', document_id: doc.id, description, quantity: '1', unit_price: price, taxable, ...(product_id ? { product_id } : {}) });
  }
  return doc.id;
}
const issued = async (t, contactId, lines) => { const id = await draft(t, contactId, lines); await t.must('payments', { action: 'finalize', document_id: id }); return id; };
const contact = async (t, name) => (await t.must('contacts', { action: 'create', name })).id;
const view = (t, id) => pay.readDocument(t.scope, id);

// ---------------------------------------------------------------------------------------------- prices
test('catalog prices: one-time and recurring prices fill lines, edits never change a document, other workspaces are walled off', async () => {
  const a = await tenant('prices-a@example.com'); const b = await tenant('prices-b@example.com');
  const prod = await a.must('payments', { action: 'save-product', name: 'Gutter service', price: '100', unit: 'each', taxable: '1' });
  const other = await a.must('payments', { action: 'save-product', name: 'Inspection', price: '25', unit: 'each' });
  const once = await a.must('payments', { action: 'save-price', product_id: prod.id, label: 'Single visit', kind: 'one_time', amount: '80.00' });
  const monthly = await a.must('payments', { action: 'save-price', product_id: prod.id, label: 'Monthly plan', kind: 'recurring', amount: '55.55', compare_at: '60', interval_unit: 'month', interval_count: '1' });
  const biweekly = await a.must('payments', { action: 'save-price', product_id: prod.id, label: 'Every other week', kind: 'recurring', amount: '30', interval_unit: 'week', interval_count: '2' });
  // validation
  assert.equal((await a.act('payments', { action: 'save-price', product_id: prod.id, kind: 'recurring', amount: '10' })).statusCode, 400, 'recurring needs a period');
  assert.equal((await a.act('payments', { action: 'save-price', product_id: prod.id, kind: 'one_time', amount: '10', compare_at: '10' })).statusCode, 400, 'compare-at must be higher');
  assert.equal((await a.act('payments', { action: 'save-price', product_id: prod.id, kind: 'one_time', amount: '10.001' })).statusCode, 400, 'whole cents only');
  assert.equal((await a.act('payments', { action: 'save-price', product_id: 99999, kind: 'one_time', amount: '10' })).statusCode, 404);

  const c = await contact(a, 'Pat');
  const inv = (await a.must('payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: c, title: 'Plan' })).id;
  const line = await a.must('payments', { action: 'add-line', document_id: inv, price_id: monthly.id, quantity: '3' });
  assert.equal(line.total_cents, 16665, '3 x $55.55');
  await a.must('payments', { action: 'add-line', document_id: inv, price_id: biweekly.id, quantity: '1' });
  await a.must('payments', { action: 'add-line', document_id: inv, price_id: once.id, quantity: '1', description: 'Custom words' });
  let d = await view(a, inv);
  assert.deepEqual(d.lines.map((l) => [l.description, Number(l.unit_price_cents), l.unit, Number(l.price_id)]), [
    ['Gutter service - Monthly plan (every month)', 5555, 'month', Number(monthly.id)],
    ['Gutter service - Every other week (every 2 weeks)', 3000, 'each', Number(biweekly.id)],
    ['Custom words', 8000, 'each', Number(once.id)],
  ]);
  assert.equal(Number(d.subtotal_cents), 16665 + 3000 + 8000);
  // changing or archiving a price never touches a document already made
  await a.must('payments', { action: 'save-price', price_id: monthly.id, product_id: prod.id, label: 'Monthly plan', kind: 'recurring', amount: '70', interval_unit: 'month', interval_count: '1' });
  await a.must('payments', { action: 'save-price', price_id: once.id, product_id: prod.id, label: 'Single visit', kind: 'one_time', amount: '80', archived: '1' });
  d = await view(a, inv);
  assert.equal(Number(d.lines[0].unit_price_cents), 5555);
  assert.equal((await a.act('payments', { action: 'add-line', document_id: inv, price_id: once.id, quantity: '1' })).statusCode, 404, 'an archived price is gone from the picker');
  assert.equal((await a.act('payments', { action: 'add-line', document_id: inv, product_id: other.id, price_id: monthly.id, quantity: '1' })).statusCode, 400, 'price of another product');
  const page = await a.read('payments', '&tab=products');
  assert.deepEqual(page.extra.prices.map((p) => Number(p.amount_cents)).sort(), [3000, 7000]);
  // a price override on the line wins over the catalog amount
  const line2 = await a.must('payments', { action: 'add-line', document_id: inv, price_id: biweekly.id, quantity: '2', unit_price: '25' });
  assert.equal(line2.total_cents > 0, true);
  // workspace isolation
  const cb = await contact(b, 'Lee');
  const invB = (await b.must('payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: cb })).id;
  assert.equal((await b.act('payments', { action: 'add-line', document_id: invB, price_id: biweekly.id, quantity: '1' })).statusCode, 404, 'a price from another workspace');
  assert.equal((await b.act('payments', { action: 'save-price', product_id: prod.id, kind: 'one_time', amount: '1' })).statusCode, 404, 'a product from another workspace');
  assert.equal((await b.read('payments', '&tab=products')).extra.prices.length, 0);
});

// ---------------------------------------------------------------------------------------------- coupons
test('coupon totals: discount comes off the subtotal with the typed discount, tax is figured after, recomputed as lines change', async () => {
  const a = await tenant('coupon-a@example.com');
  await a.must('payments', { action: 'save-settings', business_name: 'CRR', tax_rate: '6' });
  const c = await contact(a, 'Pat');
  const ten = await a.must('payments', { action: 'save-coupon', name: 'Ten off', code: 'ten10', kind: 'percent', percent: '10' });
  assert.equal(ten.code, 'TEN10', 'codes are upper case');
  const id = await draft(a, c, [['Install', '100.00', '1'], ['Permit', '50.00', '0']]);
  const r = await a.must('payments', { action: 'apply-coupon', document_id: id, code: 'Ten10' });
  assert.equal(r.coupon_discount_cents, 1500);
  let d = await view(a, id);
  // taxable $100.00, its share of the $15.00 discount = 1000, so tax = (10000 - 1000) x 6% = 540
  assert.deepEqual([d.subtotal_cents, d.discount_cents, d.coupon_discount_cents, d.tax_cents, d.total_cents].map(Number), [15000, 1500, 1500, 540, 14040]);
  assert.equal(d.coupon_code, 'TEN10');
  const oracle = pay.totals([{ quantity_milli: 1000, unit_price_cents: 10000, taxable: 1 }, { quantity_milli: 1000, unit_price_cents: 5000, taxable: 0 }], 1500n, 600);
  assert.equal(Number(oracle.total), 14040);
  // a typed discount on top: both come off the subtotal
  await a.must('payments', { action: 'update-document', document_id: id, title: 'Job', discount: '10', tax_rate: '6' });
  d = await view(a, id);
  assert.deepEqual([d.discount_cents, d.coupon_discount_cents, d.tax_cents, d.total_cents].map(Number), [2500, 1500, 500, 13000]);
  // the form shows only the typed part, and saving it again never counts the coupon twice
  await a.must('payments', { action: 'update-document', document_id: id, title: 'Job', discount: String((Number(d.discount_cents) - Number(d.coupon_discount_cents)) / 100), tax_rate: '6' });
  assert.equal(Number((await view(a, id)).total_cents), 13000);
  // a new line raises the percent coupon with the subtotal
  await a.must('payments', { action: 'add-line', document_id: id, description: 'Flashing', quantity: '1', unit_price: '100', taxable: '1' });
  d = await view(a, id);
  assert.deepEqual([d.subtotal_cents, d.discount_cents, d.coupon_discount_cents, d.tax_cents, d.total_cents].map(Number), [25000, 3500, 2500, 1032, 22532]);
  // removing the coupon leaves the typed discount
  await a.must('payments', { action: 'remove-coupon', document_id: id });
  d = await view(a, id);
  assert.deepEqual([d.discount_cents, d.coupon_discount_cents, d.tax_cents, d.total_cents].map(Number), [1000, 0, 1152, 25152]);
  assert.equal(d.coupon_id, null);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_coupon_redemptions WHERE released_at IS NULL')).n), 0);
  // half-up rounding: 10% of $33.35 is 333.5 cents -> 334
  const odd = await draft(a, c, [['Odd', '33.35', '0']]);
  await a.must('payments', { action: 'apply-coupon', document_id: odd, code: 'TEN10' });
  assert.equal(Number((await view(a, odd)).coupon_discount_cents), 334);
  // a fixed coupon never takes more than the document
  await a.must('payments', { action: 'save-coupon', name: 'Big', code: 'BIGOFF', kind: 'fixed', amount: '500' });
  const small = await draft(a, c, [['Small', '40.00', '1']]);
  await a.must('payments', { action: 'apply-coupon', document_id: small, code: 'BIGOFF' });
  d = await view(a, small);
  assert.deepEqual([d.discount_cents, d.tax_cents, d.total_cents].map(Number), [4000, 0, 0]);
  // invalid coupon input
  assert.equal((await a.act('payments', { action: 'save-coupon', name: 'x', code: 'zz9', kind: 'percent', percent: '100.5' })).statusCode, 400);
  assert.equal((await a.act('payments', { action: 'save-coupon', name: 'x', code: 'zz9', kind: 'fixed', amount: '0' })).statusCode, 400);
  assert.equal((await a.act('payments', { action: 'save-coupon', name: 'x', code: 'zz9', kind: 'percent', percent: '5', starts_on: '2026-05-02', ends_on: '2026-05-01' })).statusCode, 400);
  assert.equal((await a.act('payments', { action: 'save-coupon', name: 'dupe', code: 'TEN10', kind: 'percent', percent: '5' })).statusCode, 409, 'codes are unique');
  assert.equal((await a.act('payments', { action: 'apply-coupon', document_id: id, code: 'NOPE99' })).statusCode, 404);
});

test('coupon rules: start and end day, use limit, once per customer, a race for the last use, products, voiding gives the use back', async () => {
  const a = await tenant('rules-a@example.com');
  const c1 = await contact(a, 'One'); const c2 = await contact(a, 'Two');
  const applyCode = (document_id, code) => a.act('payments', { action: 'apply-coupon', document_id, code });
  const uses = async (code) => Number((await one('SELECT COUNT(*) n FROM crm_coupon_redemptions r JOIN crm_coupons c ON c.id=r.coupon_id WHERE c.code=? AND r.released_at IS NULL', [code])).n);
  const mk = (code, extra = {}) => a.must('payments', { action: 'save-coupon', name: code, code, kind: 'percent', percent: '10', ...extra });
  const doc = (contactId = c1) => draft(a, contactId, [['Work', '100.00', '0']]);

  // dates: the end day is included, a start day in the future and an end day in the past are refused
  await mk('LASTDAY', { ends_on: shiftDay(0) }); await mk('EXPIRED', { ends_on: shiftDay(-1) }); await mk('FUTURE', { starts_on: shiftDay(1) });
  assert.equal((await applyCode(await doc(), 'LASTDAY')).statusCode, 200, 'valid through its last day');
  const gone = await applyCode(await doc(), 'EXPIRED'); assert.equal(gone.statusCode, 409); assert.match(gone.body, /expired/);
  const early = await applyCode(await doc(), 'FUTURE'); assert.equal(early.statusCode, 409); assert.match(early.body, /starts on/);

  // use limit: one use, reapplying to the same draft does not count twice, removal and void give it back
  await mk('ONLY1', { max_redemptions: '1' });
  const d1 = await doc(c1); const d2 = await doc(c2);
  assert.equal((await applyCode(d1, 'ONLY1')).statusCode, 200);
  assert.equal((await applyCode(d1, 'ONLY1')).statusCode, 200, 'same document again is not a second use');
  assert.equal(await uses('ONLY1'), 1);
  const full = await applyCode(d2, 'ONLY1'); assert.equal(full.statusCode, 409); assert.match(full.body, /use limit/);
  await a.must('payments', { action: 'remove-coupon', document_id: d1 });
  assert.equal((await applyCode(d2, 'ONLY1')).statusCode, 200, 'the use came back');
  await a.must('payments', { action: 'void', document_id: d2 });
  assert.equal(await uses('ONLY1'), 0, 'a void document gives its use back');
  assert.equal((await applyCode(d1, 'ONLY1')).statusCode, 200);
  const d3 = await doc(c2);
  assert.equal((await applyCode(d3, 'ONLY1')).statusCode, 409);

  // once per customer
  await mk('SOLO', { once_per_customer: '1' });
  const s1 = await doc(c1); const s2 = await doc(c1); const s3 = await doc(c2);
  assert.equal((await applyCode(s1, 'SOLO')).statusCode, 200);
  const twice = await applyCode(s2, 'SOLO'); assert.equal(twice.statusCode, 409); assert.match(twice.body, /already used/);
  assert.equal((await applyCode(s3, 'SOLO')).statusCode, 200, 'another customer may use it');

  // a race for the last use: exactly one of two simultaneous applies wins
  await mk('RACE', { max_redemptions: '1' });
  const r1 = await doc(c1); const r2 = await doc(c2);
  const both = await Promise.all([applyCode(r1, 'RACE'), applyCode(r2, 'RACE')]);
  assert.deepEqual(both.map((x) => x.statusCode).sort(), [200, 409]);
  assert.equal(await uses('RACE'), 1);

  // a coupon limited to products discounts only those lines, and needs one on the document
  const prodA = await a.must('payments', { action: 'save-product', name: 'Shingles', price: '100', unit: 'sq' });
  const prodB = await a.must('payments', { action: 'save-product', name: 'Gutters', price: '50', unit: 'lf' });
  await a.must('payments', { action: 'save-coupon', name: 'Shingle deal', code: 'SHINGLE50', kind: 'percent', percent: '50', product_ids: [prodA.id] });
  const mixed = await draft(a, c1, [['Shingles', '100.00', '0', prodA.id], ['Gutters', '50.00', '0', prodB.id]]);
  assert.equal((await applyCode(mixed, 'SHINGLE50')).statusCode, 200);
  assert.equal(Number((await view(a, mixed)).coupon_discount_cents), 5000, '50% of the shingle line only');
  const none = await draft(a, c1, [['Gutters', '50.00', '0', prodB.id]]);
  assert.equal((await applyCode(none, 'SHINGLE50')).statusCode, 409);
  assert.equal((await a.act('payments', { action: 'save-coupon', name: 'x', code: 'BADPROD', kind: 'percent', percent: '5', product_ids: [999999] })).statusCode, 404);

  // only a draft takes a coupon; credits do not
  const sent = await issued(a, c1, [['Done', '10.00', '0']]);
  assert.equal((await applyCode(sent, 'LASTDAY')).statusCode, 409);
  const credit = await a.must('payments', { action: 'create-document', kind: 'credit', contact_id: c1 });
  assert.equal((await applyCode(credit.id, 'LASTDAY')).statusCode, 400);

  // listing: tabs by state
  const all = (await a.read('payments', '&tab=coupons')).extra.coupons;
  const state = Object.fromEntries(all.map((x) => [x.code, x.state]));
  assert.equal(state.LASTDAY, 'active'); assert.equal(state.EXPIRED, 'expired'); assert.equal(state.FUTURE, 'scheduled');
  assert.deepEqual((await a.read('payments', '&tab=coupons&status=expired')).extra.coupons.map((x) => x.code), ['EXPIRED']);
});

test('coupon on an estimate carries to its invoice once, finalize refuses an expired coupon, roles and workspaces', async () => {
  const a = await tenant('carry-a@example.com'); const b = await tenant('carry-b@example.com');
  const c = await contact(a, 'Pat');
  await a.must('payments', { action: 'save-coupon', name: 'Ten', code: 'TEN10', kind: 'percent', percent: '10', max_redemptions: '1' });
  const est = await draft(a, c, [['Roof', '1000.00', '0']], 'estimate');
  await a.must('payments', { action: 'apply-coupon', document_id: est, code: 'TEN10' });
  await a.must('payments', { action: 'finalize', document_id: est });
  assert.equal(Number((await view(a, est)).total_cents), 90000);
  const inv = await a.must('payments', { action: 'convert', document_id: est });
  await a.must('payments', { action: 'set-due-date', document_id: inv.id, due_date: '2026-12-31' }); // a converted invoice has no due date, and Issue now needs one
  const invDoc = await view(a, inv.id);
  assert.deepEqual([invDoc.coupon_code, Number(invDoc.coupon_discount_cents), Number(invDoc.discount_cents), Number(invDoc.total_cents)], ['TEN10', 10000, 10000, 90000]);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_coupon_redemptions WHERE released_at IS NULL')).n), 1, 'one use, not two');
  assert.equal((await one('SELECT document_id FROM crm_coupon_redemptions WHERE released_at IS NULL')).document_id, inv.id);
  // the invoice is a draft: add a line, the coupon follows; then it must still be in date to issue
  await a.must('payments', { action: 'add-line', document_id: inv.id, description: 'Extra', quantity: '1', unit_price: '1000', taxable: '0' });
  assert.equal(Number((await view(a, inv.id)).coupon_discount_cents), 20000);
  await q('UPDATE crm_coupons SET ends_on=? WHERE code=?', [shiftDay(-1), 'TEN10']);
  const late = await a.act('payments', { action: 'finalize', document_id: inv.id });
  assert.equal(late.statusCode, 409); assert.match(late.body, /expired/);
  await a.must('payments', { action: 'remove-coupon', document_id: inv.id });
  assert.equal((await a.must('payments', { action: 'finalize', document_id: inv.id })).status, 'issued');
  assert.equal(Number((await view(a, inv.id)).total_cents), 200000);
  // roles: a member applies coupons but only an owner or admin makes them
  const m = await addUser(a, 'member', 'member-carry@example.com');
  assert.equal((await m.act('payments', { action: 'save-coupon', name: 'm', code: 'MEMBERS', kind: 'percent', percent: '5' })).statusCode, 403);
  await q('UPDATE crm_coupons SET ends_on=NULL WHERE code=?', ['TEN10']);
  const md = await draft(a, c, [['Work', '100.00', '0']]);
  assert.equal((await m.act('payments', { action: 'apply-coupon', document_id: md, code: 'TEN10' })).statusCode, 200);
  // workspace isolation
  const cb = await contact(b, 'Lee'); const db = await draft(b, cb, [['Work', '100.00', '0']]);
  assert.equal((await b.act('payments', { action: 'apply-coupon', document_id: db, code: 'TEN10' })).statusCode, 404, "another workspace's code");
  assert.equal((await b.act('payments', { action: 'apply-coupon', document_id: md, code: 'TEN10' })).statusCode, 404, "another workspace's document");
  assert.equal((await b.read('payments', '&tab=coupons')).extra.coupons.length, 0);
  await b.must('payments', { action: 'save-coupon', name: 'B ten', code: 'TEN10', kind: 'fixed', amount: '5' }); // the same code is free in another workspace
});

// ---------------------------------------------------------------------------------------------- gift cards
test('gift cards: issue, redeem against an invoice as a payment, overdraw refused, replay safe, reversal restores, void, expiry', async () => {
  const a = await tenant('gift-a@example.com'); const b = await tenant('gift-b@example.com');
  const c = await contact(a, 'Pat');
  const card = await a.must('payments', { action: 'issue-gift-card', amount: '50.00', note: 'Paid by check #1042', contact_id: c });
  assert.match(card.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal(card.balance_cents, 5000);
  assert.equal((await a.act('payments', { action: 'issue-gift-card', amount: '0' })).statusCode, 400);
  assert.equal((await a.act('payments', { action: 'issue-gift-card', amount: '10', expires_on: '2020-01-01' })).statusCode, 400, 'a last day in the past');
  const m = await addUser(a, 'member', 'member-gift@example.com');
  assert.equal((await m.act('payments', { action: 'issue-gift-card', amount: '10' })).statusCode, 403, 'owner or admin issues stored value');

  const inv = await issued(a, c, [['Gutter repair', '100.00', '0']]);
  const k1 = randomUUID();
  const r1 = await a.must('payments', { action: 'redeem-gift-card', document_id: inv, code: card.code.toLowerCase(), amount: '30', request_key: k1 });
  assert.deepEqual([r1.balance_cents, r1.invoice_status, r1.paid_cents], [2000, 'partial', 3000]);
  const pay1 = await one('SELECT * FROM crm_manual_payments WHERE document_id=?', [inv]);
  assert.deepEqual([pay1.method, Number(pay1.amount_cents)], ['giftcard', 3000]);
  assert.equal(pay1.reference, `Gift card ...${card.code.slice(-4)}`, 'only the last four show on the invoice');
  // a repeated click with the same key does nothing
  const again = await a.must('payments', { action: 'redeem-gift-card', document_id: inv, code: card.code, amount: '30', request_key: k1 });
  assert.equal(again.replay, true); assert.equal(again.balance_cents, 2000);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_manual_payments WHERE document_id=?', [inv])).n), 1);
  // overdraw: more than the card holds, more than the invoice owes, draft invoice, unknown and malformed codes
  const over = await a.act('payments', { action: 'redeem-gift-card', document_id: inv, card_id: card.id, amount: '20.01', request_key: randomUUID() });
  assert.equal(over.statusCode, 400); assert.match(over.body, /left on the gift card/);
  const small = await issued(a, c, [['Inspection', '10.00', '0']]);
  const tooMuch = await a.act('payments', { action: 'redeem-gift-card', document_id: small, card_id: card.id, amount: '15', request_key: randomUUID() });
  assert.equal(tooMuch.statusCode, 400); assert.match(tooMuch.body, /invoice balance/);
  const dr = await draft(a, c, [['Draft', '10.00', '0']]);
  assert.equal((await a.act('payments', { action: 'redeem-gift-card', document_id: dr, card_id: card.id, amount: '5', request_key: randomUUID() })).statusCode, 409);
  assert.equal((await a.act('payments', { action: 'redeem-gift-card', document_id: inv, code: 'AAAA-BBBB-CCCC', amount: '5', request_key: randomUUID() })).statusCode, 404);
  assert.equal((await a.act('payments', { action: 'redeem-gift-card', document_id: inv, code: 'short', amount: '5', request_key: randomUUID() })).statusCode, 400);
  assert.equal((await a.act('payments', { action: 'redeem-gift-card', document_id: inv, card_id: card.id, amount: '5' })).statusCode, 400, 'a request key is required');
  assert.equal(Number((await one('SELECT balance_cents FROM crm_gift_cards WHERE id=?', [card.id])).balance_cents), 2000, 'refusals changed nothing');
  // expired and void cards
  await q('UPDATE crm_gift_cards SET expires_on=? WHERE id=?', ['2020-01-01', card.id]);
  assert.equal((await a.act('payments', { action: 'redeem-gift-card', document_id: inv, card_id: card.id, amount: '5', request_key: randomUUID() })).statusCode, 409);
  await q('UPDATE crm_gift_cards SET expires_on=NULL WHERE id=?', [card.id]);
  // paying the rest with the card closes the invoice at zero balance
  const k2 = randomUUID();
  await a.must('payments', { action: 'redeem-gift-card', document_id: small, card_id: card.id, amount: '10', request_key: k2 });
  assert.equal((await view(a, small)).status, 'paid');
  assert.equal(Number((await one('SELECT balance_cents FROM crm_gift_cards WHERE id=?', [card.id])).balance_cents), 1000);
  // reversing a gift card payment puts the money back, once, and a gift card payment cannot be moved
  const pid = (await one('SELECT id FROM crm_manual_payments WHERE document_id=? AND method=?', [small, 'giftcard'])).id;
  const inv2 = await issued(a, c, [['Other', '50.00', '0']]);
  const mv = await a.act('payments', { action: 'move-payment', payment_id: pid, to_document_id: inv2 });
  assert.equal(mv.statusCode, 409); assert.match(mv.body, /cannot be moved/);
  await a.must('payments', { action: 'reverse-payment', payment_id: pid, reason: 'wrong invoice' });
  assert.equal(Number((await one('SELECT balance_cents FROM crm_gift_cards WHERE id=?', [card.id])).balance_cents), 2000);
  assert.equal((await view(a, small)).status, 'issued');
  assert.equal((await a.act('payments', { action: 'reverse-payment', payment_id: pid })).statusCode, 409, 'a reversal happens once');
  assert.equal(Number((await one('SELECT balance_cents FROM crm_gift_cards WHERE id=?', [card.id])).balance_cents), 2000);
  const detail = (await a.read('payments', `&tab=giftcards&card=${card.id}`)).extra.giftCard;
  assert.deepEqual(detail.ledger.map((l) => [l.kind, Number(l.amount_cents), Number(l.balance_after_cents)]), [['issue', 5000, 5000], ['redeem', 3000, 2000], ['redeem', 1000, 1000], ['restore', 1000, 2000]]);
  // the ledger always adds up
  const sum = detail.ledger.reduce((s, l) => s + (l.kind === 'issue' || l.kind === 'restore' ? Number(l.amount_cents) : -Number(l.amount_cents)), 0);
  assert.equal(sum, Number(detail.balance_cents));
  // workspace isolation
  const cb = await contact(b, 'Lee'); const invB = await issued(b, cb, [['Work', '20.00', '0']]);
  assert.equal((await b.act('payments', { action: 'redeem-gift-card', document_id: invB, code: card.code, amount: '5', request_key: randomUUID() })).statusCode, 404, "another workspace's card");
  assert.equal((await b.act('payments', { action: 'redeem-gift-card', document_id: inv2, card_id: card.id, amount: '5', request_key: randomUUID() })).statusCode, 404);
  assert.equal((await b.read('payments', '&tab=giftcards')).extra.giftCards.length, 0);
  assert.equal((await b.act('payments', { action: 'void-gift-card', card_id: card.id })).statusCode, 404);
  // void
  await a.must('payments', { action: 'void-gift-card', card_id: card.id });
  const dead = await a.act('payments', { action: 'redeem-gift-card', document_id: inv2, card_id: card.id, amount: '5', request_key: randomUUID() });
  assert.equal(dead.statusCode, 409); assert.match(dead.body, /void/);
  assert.equal(Number((await one('SELECT balance_cents FROM crm_gift_cards WHERE id=?', [card.id])).balance_cents), 0);
});

test('gift cards: two redeems racing for one balance cannot overdraw it', async () => {
  const a = await tenant('giftrace@example.com');
  const c = await contact(a, 'Pat');
  const card = await a.must('payments', { action: 'issue-gift-card', amount: '50.00' });
  const i1 = await issued(a, c, [['One', '30.00', '0']]); const i2 = await issued(a, c, [['Two', '30.00', '0']]);
  const res = await Promise.all([i1, i2].map((document_id) => a.act('payments', { action: 'redeem-gift-card', document_id, card_id: card.id, amount: '30', request_key: randomUUID() })));
  assert.deepEqual(res.map((r) => r.statusCode).sort(), [200, 400]);
  assert.equal(Number((await one('SELECT balance_cents FROM crm_gift_cards WHERE id=?', [card.id])).balance_cents), 2000);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_manual_payments WHERE method='giftcard'")).n), 1);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_gift_card_ledger WHERE kind='redeem'")).n), 1);
});

// ---------------------------------------------------------------------------------------------- recurring schedules
test('recurring invoices: a template repeats every N months or weeks, no duplicates, month-end days hold, catch-up is capped, stops where told', async () => {
  const a = await tenant('rec-a@example.com'); const b = await tenant('rec-b@example.com');
  await a.must('payments', { action: 'save-settings', business_name: 'CRR', tax_rate: '6' });
  const c = await contact(a, 'Pat');
  const prod = await a.must('payments', { action: 'save-product', name: 'Quarterly service', price: '100', unit: 'each', taxable: '1' });
  const price = await a.must('payments', { action: 'save-price', product_id: prod.id, label: 'Plan', kind: 'recurring', amount: '123.45', interval_unit: 'month', interval_count: '1' });
  const tpl = (await a.must('payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: c, title: 'Monthly service' })).id;
  await a.must('payments', { action: 'add-line', document_id: tpl, price_id: price.id, quantity: '2' });
  await a.must('payments', { action: 'add-line', document_id: tpl, description: 'Parts', quantity: '1', unit_price: '10', taxable: '0' });
  await a.must('payments', { action: 'update-document', document_id: tpl, title: 'Monthly service', discount: '5', tax_rate: '6' });
  const t = await view(a, tpl);

  // validation and isolation
  const bad = (extra) => a.act('payments', { action: 'create-schedule', template_document_id: tpl, interval_unit: 'month', interval_count: '1', start_on: '2026-01-31', ...extra });
  assert.equal((await bad({ interval_unit: 'day' })).statusCode, 400);
  assert.equal((await bad({ interval_count: '0' })).statusCode, 400);
  assert.equal((await bad({ start_on: '2026-02-30' })).statusCode, 400);
  assert.equal((await bad({ ends_on: '2026-01-01' })).statusCode, 400);
  assert.equal((await bad({ max_runs: '0' })).statusCode, 400);
  assert.equal((await b.act('payments', { action: 'create-schedule', template_document_id: tpl, interval_unit: 'month', interval_count: '1', start_on: '2026-01-31' })).statusCode, 404, 'a template from another workspace');

  const made = await a.must('payments', { action: 'create-schedule', template_document_id: tpl, name: 'Monthly', interval_unit: 'month', interval_count: '1', start_on: '2026-01-31', max_runs: '3', due_days: '10' });
  const scope = a.scope;
  assert.deepEqual((await sched.runSchedule(scope, made.id, { today: '2026-01-30' })).made, [], 'not due yet');
  const r1 = await sched.runSchedule(scope, made.id, { today: '2026-01-31' });
  assert.equal(r1.made.length, 1);
  const d1 = await view(a, r1.made[0]);
  assert.deepEqual([d1.kind, d1.status, d1.contact_id, ymd(d1.issue_date), ymd(d1.due_date), Number(d1.source_document_id)], ['invoice', 'draft', t.contact_id, '2026-01-31', '2026-02-10', Number(tpl)]);
  assert.deepEqual([d1.subtotal_cents, d1.discount_cents, d1.tax_cents, d1.total_cents].map(Number), [t.subtotal_cents, t.discount_cents, t.tax_cents, t.total_cents].map(Number), 'same money as the template');
  assert.deepEqual(d1.lines.map((l) => [l.description, Number(l.unit_price_cents), Number(l.quantity_milli), l.price_id == null ? null : Number(l.price_id)]),
    t.lines.map((l) => [l.description, Number(l.unit_price_cents), Number(l.quantity_milli), l.price_id == null ? null : Number(l.price_id)]));
  let row = await one('SELECT * FROM crm_invoice_schedules WHERE id=?', [made.id]);
  assert.deepEqual([ymd(row.next_run_on), Number(row.runs), row.status], ['2026-02-28', 1, 'active']);
  // the same day twice makes no second invoice
  assert.deepEqual((await sched.runSchedule(scope, made.id, { today: '2026-01-31' })).made, []);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_documents WHERE source_document_id=? AND kind='invoice'", [tpl])).n), 1);
  // two periods missed: both are made (Feb 28 then Mar 31, the 31st comes back), and max_runs ends it
  const r2 = await sched.runSchedule(scope, made.id, { today: '2026-03-31' });
  assert.equal(r2.made.length, 2);
  assert.deepEqual((await q("SELECT issue_date FROM crm_documents WHERE source_document_id=? ORDER BY issue_date", [tpl])).map((x) => ymd(x.issue_date)), ['2026-01-31', '2026-02-28', '2026-03-31']);
  row = await one('SELECT * FROM crm_invoice_schedules WHERE id=?', [made.id]);
  assert.deepEqual([Number(row.runs), row.status], [3, 'ended']);
  assert.deepEqual((await sched.runSchedule(scope, made.id, { today: '2027-01-01' })).made, [], 'ended stays ended');
  assert.equal((await a.act('payments', { action: 'set-schedule-status', schedule_id: made.id, status: 'active' })).statusCode, 409);

  // catch-up is capped per run; the rest waits for the next tick
  const weekly = await a.must('payments', { action: 'create-schedule', template_document_id: tpl, interval_unit: 'week', interval_count: '1', start_on: '2026-01-05' });
  const capped = await sched.runSchedule(scope, weekly.id, { today: '2026-12-31' });
  assert.equal(capped.made.length, sched.MAX_PER_TICK);
  assert.equal(ymd((await one('SELECT next_run_on FROM crm_invoice_schedules WHERE id=?', [weekly.id])).next_run_on), '2026-01-26');
  // pause stops runs, resume restarts them
  await a.must('payments', { action: 'set-schedule-status', schedule_id: weekly.id, status: 'paused' });
  assert.deepEqual((await sched.runSchedule(scope, weekly.id, { today: '2026-12-31' })).made, []);
  await a.must('payments', { action: 'set-schedule-status', schedule_id: weekly.id, status: 'ended' });

  // issue automatically: numbered and issued, still nothing sent
  const auto = await a.must('payments', { action: 'create-schedule', template_document_id: tpl, interval_unit: 'week', interval_count: '2', start_on: '2026-10-19', auto_issue: '1', max_runs: '1' });
  const ra = await sched.runSchedule(scope, auto.id, { today: '2026-10-19' });
  assert.equal(ra.issued.length, 1);
  const da = await view(a, ra.made[0]);
  assert.equal(da.status, 'issued'); assert.match(da.number, /^INV-\d{4}$/);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_manual_payments')).n), 0, 'no payment is ever taken');

  // the page lists schedules; the worker entry point is workspace-aware and idempotent
  const w1 = await a.must('payments', { action: 'create-schedule', template_document_id: tpl, interval_unit: 'month', interval_count: '1', start_on: '2026-05-01' });
  const cb = await contact(b, 'Lee');
  const tb = await issued(b, cb, [['B work', '10.00', '0']]);
  await b.must('payments', { action: 'create-schedule', template_document_id: tb, interval_unit: 'month', interval_count: '1', start_on: '2026-05-01' });
  const tick = await sched.runDueSchedules({ today: '2026-05-01' });
  assert.equal(tick.drafts, 2); assert.equal(tick.errors, 0);
  assert.equal((await sched.runDueSchedules({ today: '2026-05-01' })).drafts, 0, 'a second tick on the same day makes nothing');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_documents WHERE workspace_id=? AND source_document_id=?', [b.workspaceId, tb])).n), 1);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_documents WHERE workspace_id=? AND source_document_id=?', [a.workspaceId, tb])).n), 0, 'never into another workspace');
  const list = (await a.read('payments', '&tab=recurring')).extra;
  assert.equal(list.schedules.some((s) => Number(s.id) === Number(w1.id)), true);
  assert.equal((await b.read('payments', '&tab=recurring')).extra.schedules.every((s) => Number(s.id) !== Number(w1.id)), true);
  assert.equal((await b.act('payments', { action: 'set-schedule-status', schedule_id: w1.id, status: 'paused' })).statusCode, 404);
});
