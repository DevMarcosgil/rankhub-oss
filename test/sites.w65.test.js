// test/sites.w65.test.js — GHL parity W6.5 (native stores), each behind a flag that defaults off:
// CRM_STORE_BULK_EDIT (D-A4-048 grid edit of products), CRM_STORE_PICKUP (D-A4-050 pickup), CRM_STORE_REVIEWS (D-A4-040 reviews).
// Tenant isolation, roles, the fixed review answers and the money of a pickup order are checked. No payment provider is called.
// Needs MariaDB: TEST_DATABASE_URL=.../rankhub_w65 node --test test/sites.w65.test.js. Names and addresses are fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const S = await import('../src/sites/store.js');
const C = await import('../src/sites/commerce.js');
const SW = await import('../src/sites/store-w65.js');
const { config } = await import('../src/config.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); setFlags(false); });

const UA = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/130 TestBrowser' };
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
const FLAGS = ['storeBulkEdit', 'storePickup', 'storeReviews'];
const setFlags = (on) => { for (const f of FLAGS) config.crm[f] = on; };
let seq = 0;
async function tenant() {
  seq += 1;
  const email = `w65${seq}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `W65 ${seq}` });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `w65-${seq}.example`])).insertId);
  const mk = (uid, role = 'owner') => {
    const b = createBrowser(app, { cookie: `rh_session=${session(uid, workspaceId)}` });
    return {
      b, uid, scope: { workspaceId, projectId, userId: uid, admin: role === 'owner' },
      act: (payload) => b.post(`/crm/sites?format=json&project=${projectId}`, payload),
      must: async (payload) => { const r = await b.post(`/crm/sites?format=json&project=${projectId}`, payload); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json().result; },
      read: async (extra = '') => { const r = await b.get(`/crm/sites?format=json&project=${projectId}${extra}`); assert.equal(r.statusCode, 200, r.body.slice(0, 200)); return r.json(); },
    };
  };
  const owner = mk(userId);
  const addUser = async (role) => {
    const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [workspaceId, `${role}-${randomUUID().slice(0, 6)}@example.com`, hashPassword('longenough123'), `${role} person`, role]);
    return mk(Number(r.insertId), role);
  };
  return { workspaceId, userId, projectId, ...owner, addUser };
}
async function makeStore(t, name = 'Shop') {
  const r = await t.must({ action: 'create-site', kind: 'store', name, template_key: 'store-front' });
  return { id: r.id, slug: r.slug };
}
async function product(t, siteId, name, extra = {}) {
  const r = await t.must({ action: 'save-product', site_id: siteId, name, price: '20.00', status: 'active', requires_shipping: '0', ...extra });
  return r.id;
}
const storeRow = async (siteId) => (await q('SELECT * FROM site_sites WHERE id=?', [siteId]))[0];
const buyer = { name: 'Dana Example', email: 'dana@example.com', phone: '' };
async function placeOrder(site, items, extra = {}) {
  return C.placeOrder(site, { name: buyer.name, email: buyer.email, phone: buyer.phone, request_key: randomUUID(), items, ship_to: { addr1: '1 Main St', city: 'Richmond', region: 'KY', postal: '40475', country: 'US' }, ...extra }, { ip: '127.0.0.1', ua: 'test' });
}

test('flags default off, and with them off the store has no new surface', async () => {
  for (const f of FLAGS) assert.equal(config.crm[f], false, `${f} must default off`);
  const t = await tenant();
  const s = await makeStore(t);
  const pid = await product(t, s.id, 'Mug');
  const r = await t.read(`&site=${s.id}&tab=stores`);
  assert.equal(r.extra.storeW65, undefined, 'no W6.5 data in the store page JSON');
  const bulk = await t.act({ action: 'bulk-edit-products', site_id: s.id, [`p_${pid}_price`]: '5.00' });
  assert.equal(bulk.statusCode, 400, 'the bulk action is not registered with the flag off');
  const pick = await t.act({ action: 'save-pickup', site_id: s.id, address: '1 Main', enabled: '1' });
  assert.equal(pick.statusCode, 400);
  const mod = await t.act({ action: 'moderate-store-review', site_id: s.id, review_id: 1, status: 'published' });
  assert.equal(mod.statusCode, 400);
  const row = await storeRow(s.id);
  assert.equal(Number(row.settings ? (JSON.parse(row.settings).pickup ? 1 : 0) : 0), 0, 'no pickup settings written');
  assert.equal(Number((await q('SELECT price_cents FROM site_products WHERE id=?', [pid]))[0].price_cents), 2000, 'the price did not change');
  assert.equal(await C.pickupRequested({ ...row, settings: row.settings }, { delivery: 'pickup' }), null, 'pickup is ignored with the flag off');
  const ctx = await C.storeCtx({ id: s.id, workspace_id: t.workspaceId, project_id: t.projectId }, [pid]);
  assert.equal(ctx.get(String(pid)).review_count, undefined, 'no ratings with the flag off');
});

test('D-A4-048 (flag on): a grid edit saves what was changed, leaves the rest, audits each change, and a bad row saves nothing', async () => {
  setFlags(true);
  const t = await tenant();
  const s = await makeStore(t);
  const a = await product(t, s.id, 'Mug');
  const b = await product(t, s.id, 'Tee');
  const c = await product(t, s.id, 'Cap', { track_stock: '1', stock: '4' });
  const page = await t.read(`&site=${s.id}&tab=stores`);
  assert.equal(page.extra.storeW65.bulkEdit, true);
  assert.equal(page.extra.storeW65.bulkRows.length, 3);
  const grid = { site_id: s.id, [`p_${a}_price`]: '24.50', [`p_${a}_status`]: 'active', [`p_${b}_price`]: '20.00', [`p_${b}_status`]: 'active', [`p_${c}_price`]: '12.00', [`p_${c}_status`]: 'active', [`p_${c}_stock`]: '9' };
  const prev = await t.must({ action: 'bulk-edit-products', ...grid });
  assert.equal(prev.preview, true, 'the first submit only previews');
  assert.deepEqual(prev.changes.map((x) => [x.id, x.price_old, x.price_new]), [[a, '20.00', '24.50'], [c, '20.00', '12.00']], 'old and new values are listed');
  assert.equal(Number((await q('SELECT price_cents FROM site_products WHERE id=?', [a]))[0].price_cents), 2000, 'the preview writes nothing');
  assert.equal(Number((await q("SELECT COUNT(*) AS n FROM crm_activity WHERE action='site.product_bulk_edit'"))[0].n), 0, 'the preview audits nothing');
  const res = await t.must({ action: 'bulk-edit-products', ...grid, confirm: '1' });
  assert.deepEqual(res, { changed: 2, unchanged: 1 }, 'the untouched Tee is not counted as changed');
  const rows = await q('SELECT id, price_cents, stock, status FROM site_products WHERE site_id=? ORDER BY id', [s.id]);
  assert.equal(Number(rows[0].price_cents), 2450); assert.equal(Number(rows[1].price_cents), 2000);
  assert.equal(Number(rows[2].price_cents), 1200); assert.equal(Number(rows[2].stock), 9);
  const audit = await q("SELECT entity_id, actor_id, detail FROM crm_activity WHERE action='site.product_bulk_edit' AND workspace_id=? ORDER BY id", [t.workspaceId]);
  assert.equal(audit.length, 2, 'one audit row per changed product');
  assert.ok(audit.every((r) => Number(r.actor_id) === t.uid), 'each audit row names the user');
  const bad = await t.act({ action: 'bulk-edit-products', site_id: s.id, [`p_${a}_price`]: '1.00', [`p_${b}_price`]: 'twelve' });
  assert.equal(bad.statusCode, 400, 'a price that is not a dollar amount is refused');
  assert.equal(Number((await q('SELECT price_cents FROM site_products WHERE id=?', [a]))[0].price_cents), 2450, 'nothing saved from a refused grid');
  const cross = await t.act({ action: 'bulk-edit-products', site_id: s.id, [`p_${a}_price`]: '1.00', [`p_999999_price`]: '1.00' });
  assert.equal(cross.statusCode, 404, 'a product id that is not in this store refuses the whole grid');
});

test('D-A4-048: another workspace, another project of the same workspace and a viewer are refused and change nothing', async () => {
  setFlags(true);
  const a = await tenant();
  const other = await tenant();
  const s = await makeStore(a);
  const p = await product(a, s.id, 'Mug');
  const crossWs = await other.act({ action: 'bulk-edit-products', site_id: s.id, [`p_${p}_price`]: '1.00' });
  assert.notEqual(crossWs.statusCode, 200, 'another workspace cannot edit this store');
  const sibling = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second-w65.example'])).insertId);
  const crossProject = await a.b.post(`/crm/sites?format=json&project=${sibling}`, { action: 'bulk-edit-products', site_id: s.id, [`p_${p}_price`]: '1.00' });
  assert.notEqual(crossProject.statusCode, 200, 'another project of the same workspace cannot edit this store');
  const viewer = await a.addUser('viewer');
  const v = await viewer.b.post(`/crm/sites?format=json&project=${a.projectId}`, { action: 'bulk-edit-products', site_id: s.id, [`p_${p}_price`]: '1.00' });
  const member = await a.addUser('member');
  const m = await member.b.post(`/crm/sites?format=json&project=${a.projectId}`, { action: 'bulk-edit-products', site_id: s.id, [`p_${p}_price`]: '1.00' });
  assert.equal(m.statusCode, 403, 'a member cannot preview or save the grid (owner or admin only)');
  const mc = await member.b.post(`/crm/sites?format=json&project=${a.projectId}`, { action: 'bulk-edit-products', site_id: s.id, [`p_${p}_price`]: '1.00', confirm: '1' });
  assert.equal(mc.statusCode, 403, 'a member cannot save the grid');
  const ownerPreview = await a.act({ action: 'bulk-edit-products', site_id: s.id, [`p_${p}_price`]: '1.00' });
  assert.equal(ownerPreview.statusCode, 200, 'an owner can preview');
  assert.equal(v.statusCode, 403, 'a viewer cannot save');
  assert.equal(Number((await q('SELECT price_cents FROM site_products WHERE id=?', [p]))[0].price_cents), 2000, 'the price is unchanged after all three refusals');
});

test('D-A4-050 (flag on): pickup is set by an owner or admin, a viewer cannot set it, and a pickup order has the store charge and no shipping', async () => {
  setFlags(true);
  const t = await tenant();
  const s = await makeStore(t);
  const p = await product(t, s.id, 'Mug', { requires_shipping: '0' });
  const kettle = await product(t, s.id, 'Kettle', { requires_shipping: '1', weight_g: '900' });
  const viewer = await t.addUser('viewer');
  const denied = await viewer.b.post(`/crm/sites?format=json&project=${t.projectId}`, { action: 'save-pickup', site_id: s.id, enabled: '1', address: '1 Main St, Richmond KY' });
  assert.equal(denied.statusCode, 403, 'a viewer cannot change pickup');
  const noAddress = await t.act({ action: 'save-pickup', site_id: s.id, enabled: '1', address: '' });
  assert.equal(noAddress.statusCode, 400, 'pickup cannot be turned on without an address');
  await t.must({ action: 'save-pickup', site_id: s.id, enabled: '1', address: '1 Main St, Richmond KY', instructions: 'Ring the bell', charge: '5.00' });
  const row = await storeRow(s.id);
  const pk = JSON.parse(row.settings).pickup;
  assert.equal(pk.enabled, 1); assert.equal(pk.charge_cents, 500);
  await S.updateSite(t.scope, { site_id: s.id, settings: { theme: { primary: '#123456' } } }); // a page save: cleanSettings must keep pickup
  assert.equal(JSON.parse((await storeRow(s.id)).settings).pickup.charge_cents, 500, 'a later page save keeps the pickup settings');
  const site = await storeRow(s.id);
  const out = await placeOrder(site, [{ product_id: p, variant_id: 0, qty: 2 }], { delivery: 'pickup' });
  assert.equal(out.total_cents, 4000 + 500, 'two mugs at $20.00 plus the $5.00 pickup charge, priced here');
  await assert.rejects(placeOrder(site, [{ product_id: kettle, variant_id: 0, qty: 1 }], { delivery: 'pickup' }), (e) => e.crm && e.message === 'An item that needs shipping cannot be picked up. Choose shipping.', 'an item that must ship is refused for pickup');
  const order = (await q('SELECT ship_to, shipping_cents, shipping_label FROM site_orders WHERE id=?', [out.order_id]))[0];
  assert.equal(order.ship_to, null, 'no shipping address is kept for pickup');
  assert.equal(Number(order.shipping_cents), 500);
  assert.match(order.shipping_label, /^Pickup at 1 Main St/);
  await t.must({ action: 'save-pickup', site_id: s.id, enabled: '0', address: '1 Main St, Richmond KY', charge: '0' });
  await assert.rejects(placeOrder(await storeRow(s.id), [{ product_id: p, variant_id: 0, qty: 1 }], { delivery: 'pickup' }), (e) => e.crm && e.message === 'This store does not offer pickup');
});

test('D-A4-040 (flag on): only a paid buyer of that product can review; every mismatch gets one answer; a review shows only once published', async () => {
  setFlags(true);
  const t = await tenant();
  const s = await makeStore(t);
  const mug = await product(t, s.id, 'Mug');
  const tee = await product(t, s.id, 'Tee');
  const site = await storeRow(s.id);
  const order = await placeOrder(site, [{ product_id: mug, variant_id: 0, qty: 1 }], { delivery: 'none' });
  const review = { order_number: order.order_id, email: buyer.email, product_id: mug, rating: 4, name: 'Dana', title: 'Good mug', body: 'Holds coffee.' };
  const unpaid = await SW.submitReview(site, review).then(() => 'accepted', (e) => e.message);
  assert.equal(unpaid, SW_MISMATCH(), 'an unpaid order cannot be reviewed');
  await C.setOrderStatus(t.scope, { order_id: order.order_id, status: 'paid' });
  assert.equal(await SW.submitReview(site, { ...review, email: 'someone@example.com' }).then(() => 'accepted', (e) => e.message), SW_MISMATCH(), 'a wrong email gets the same answer');
  assert.equal(await SW.submitReview(site, { ...review, order_number: 999999 }).then(() => 'accepted', (e) => e.message), SW_MISMATCH(), 'an order that does not exist gets the same answer');
  assert.equal(await SW.submitReview(site, { ...review, product_id: tee }).then(() => 'accepted', (e) => e.message), SW_MISMATCH(), 'a product not on that order gets the same answer');
  assert.deepEqual(await SW.submitReview(site, { ...review, website: 'spam' }), { ok: true, honeypot: true }, 'the honeypot is silent and saves nothing');
  assert.equal((await q('SELECT COUNT(*) AS n FROM site_product_reviews'))[0].n, 0);
  assert.deepEqual(await SW.submitReview(site, review), { ok: true });
  assert.deepEqual(await SW.submitReview(site, review), { ok: true, repeat: true }, 'a repeat gets the same success answer and adds no row');
  assert.equal((await q('SELECT COUNT(*) AS n FROM site_product_reviews'))[0].n, 1, 'one review per order and product');
  assert.equal((await SW.ratingsFor(site, [mug])).size, 0, 'a pending review does not count');
  const pending = (await q('SELECT id, status FROM site_product_reviews'))[0];
  assert.equal(pending.status, 'pending');
  await t.must({ action: 'moderate-store-review', site_id: s.id, review_id: pending.id, status: 'published' });
  const rat = await SW.ratingsFor(site, [mug]);
  assert.deepEqual(rat.get(String(mug)), { avg: 4, count: 1 });
  const ctx = await C.storeCtx(site, [mug]);
  assert.equal(ctx.get(String(mug)).review_count, 1);
  assert.equal(ctx.get(String(mug)).rating, 4);
  await t.must({ action: 'moderate-store-review', site_id: s.id, review_id: pending.id, status: 'hidden' });
  assert.equal((await SW.ratingsFor(site, [mug])).size, 0, 'a hidden review is kept but not shown');
  const again = await t.act({ action: 'moderate-store-review', site_id: s.id, review_id: pending.id, status: 'published' });
  assert.equal(again.statusCode, 200);
  const page = await t.read(`&site=${s.id}&tab=stores`);
  assert.equal(page.extra.storeW65.reviews.length, 1);
  const audit = await q("SELECT COUNT(*) AS n FROM crm_activity WHERE action='site.review_moderated' AND workspace_id=?", [t.workspaceId]);
  assert.equal(Number(audit[0].n), 3, 'each of the three moderations is audited');
});

test('D-A4-040: a viewer cannot moderate, and another workspace cannot read or moderate the reviews', async () => {
  setFlags(true);
  const a = await tenant();
  const other = await tenant();
  const s = await makeStore(a);
  const mug = await product(a, s.id, 'Mug');
  const site = await storeRow(s.id);
  const order = await placeOrder(site, [{ product_id: mug, variant_id: 0, qty: 1 }], { delivery: 'none' });
  await C.setOrderStatus(a.scope, { order_id: order.order_id, status: 'paid' });
  await SW.submitReview(site, { order_number: order.order_id, email: buyer.email, product_id: mug, rating: 5, title: 'Fine', body: 'Fine.' });
  const rid = (await q('SELECT id FROM site_product_reviews'))[0].id;
  const viewer = await a.addUser('viewer');
  const v = await viewer.b.post(`/crm/sites?format=json&project=${a.projectId}`, { action: 'moderate-store-review', site_id: s.id, review_id: rid, status: 'published' });
  assert.equal(v.statusCode, 403, 'a viewer cannot publish a review');
  const cross = await other.act({ action: 'moderate-store-review', site_id: s.id, review_id: rid, status: 'published' });
  assert.notEqual(cross.statusCode, 200, 'another workspace cannot moderate');
  assert.equal((await q('SELECT status FROM site_product_reviews WHERE id=?', [rid]))[0].status, 'pending');
  const seen = await other.b.get(`/crm/sites?format=json&project=${other.projectId}&tab=stores&site=${s.id}`);
  assert.ok(seen.statusCode !== 200 || !(seen.json().extra?.storeW65?.reviews || []).length, 'another workspace sees no reviews');
});

function SW_MISMATCH() {
  return 'We could not match that order number and email to a purchase of this product. Check both and try again.';
}

test('flag off: the public cart and product card carry no W6.5 markup; /review is not there; with the flags on they appear', async () => {
  const t = await tenant();
  const s = await makeStore(t);
  const mug = await product(t, s.id, 'Mug');
  await t.must({ action: 'publish-site', site_id: s.id });
  const pub = (path) => createBrowser(app).get(path, UA);
  const cart = async () => {
    const add = await createBrowser(app).post(`/site/${s.slug}/_cart/add`, { product_id: String(mug), variant_id: '0', qty: '1' }, UA);
    return createBrowser(app, { cookie: String(add.headers['set-cookie'] || '').split(',').map((c) => c.split(';')[0].trim()).join('; ') }).get(`/site/${s.slug}/cart`, UA);
  };
  const off = await cart();
  assert.equal(off.statusCode, 200);
  assert.equal(off.body.includes('name="delivery"'), false, 'no delivery choice with the flags off');
  assert.equal((await pub(`/site/${s.slug}/review`)).statusCode, 404, '/review does not exist with the flag off');
  const rv = await createBrowser(app).post(`/site/${s.slug}/_review`, { order_number: '1', email: buyer.email, product_id: String(mug), rating: '5' }, UA);
  assert.equal(rv.statusCode, 404, 'a review cannot be posted with the flag off');
  setFlags(true);
  const on = await pub(`/site/${s.slug}/review`);
  assert.equal(on.statusCode, 200);
  assert.match(on.body, /name="order_number"/);
  assert.match(on.body, /Mug/, 'the product list is public');
});

test('D-A4-050 (flag on): the cart offers pickup when the store has it on, and a pickup choice drops the shipping address and adds the charge', async () => {
  setFlags(true);
  const t = await tenant();
  const s = await makeStore(t);
  const mug = await product(t, s.id, 'Mug', { requires_shipping: '0' });
  await S.updateSite(t.scope, { site_id: s.id, settings: {} });
  await t.must({ action: 'publish-site', site_id: s.id });
  const add = await createBrowser(app).post(`/site/${s.slug}/_cart/add`, { product_id: String(mug), variant_id: '0', qty: '1' }, UA);
  const cookie = String(add.headers['set-cookie'] || '').split(',').map((c) => c.split(';')[0].trim()).filter((c) => c.includes('=')).join('; ');
  const cartBrowser = createBrowser(app, { cookie });
  const before = await cartBrowser.get(`/site/${s.slug}/cart`, UA);
  assert.equal(before.statusCode, 200);
  assert.equal(before.body.includes('name="delivery"'), false, 'no choice until pickup is on');
  await t.must({ action: 'save-pickup', site_id: s.id, enabled: '1', address: '1 Main St, Richmond KY', charge: '5.00' });
  const on = await cartBrowser.get(`/site/${s.slug}/cart`, UA);
  assert.match(on.body, /name="delivery"/, 'the cart offers the delivery choice');
  const picked = await cartBrowser.post(`/site/${s.slug}/_order`, { step: 'quote', delivery: 'pickup', name: '', email: '' }, UA);
  assert.equal(picked.statusCode, 200);
  assert.match(picked.body, /Pickup charge/, 'pickup shows its charge in the total');
  assert.doesNotMatch(picked.body, /name="addr1"/, 'no address is asked for at pickup');
});

test('D-A4-040: the order and email check locks per order after 5 tries; every refusal has the same answer and writes nothing', async () => {
  setFlags(true);
  const t = await tenant();
  const s = await makeStore(t);
  const mug = await product(t, s.id, 'Mug');
  const site = await storeRow(s.id);
  const unpaid = await placeOrder(site, [{ product_id: mug, variant_id: 0, qty: 1 }], { delivery: 'none' });
  const paid = await placeOrder(site, [{ product_id: mug, variant_id: 0, qty: 1 }], { delivery: 'none' });
  await C.setOrderStatus(t.scope, { order_id: paid.order_id, status: 'paid' });
  const answer = (p) => p.then(() => 'accepted', (e) => e.message);
  const base = { product_id: mug, rating: 5, title: 'Fine', body: 'Fine.' };
  const answers = [
    await answer(SW.submitReview(site, { ...base, order_number: unpaid.order_id, email: buyer.email })), // unpaid order
    await answer(SW.submitReview(site, { ...base, order_number: paid.order_id, email: 'someone@example.com' })), // wrong email, try 1
    await answer(SW.submitReview(site, { ...base, order_number: 999999, email: buyer.email })), // no such order
  ];
  for (let i = 2; i <= 5; i += 1) answers.push(await answer(SW.submitReview(site, { ...base, order_number: paid.order_id, email: `wrong${i}@example.com` }))); // tries 2 to 5
  answers.push(await answer(SW.submitReview(site, { ...base, order_number: paid.order_id, email: buyer.email }))); // the right email, but locked
  answers.push(await answer(SW.submitReview(site, { ...base, order_number: paid.order_id, email: 'wrong9@example.com' })));
  assert.deepEqual([...new Set(answers)], [RW_MISMATCH()], 'every refusal has one answer: unpaid, wrong email, wrong number and locked');
  assert.equal((await q('SELECT COUNT(*) AS n FROM site_product_reviews'))[0].n, 0, 'nothing was written');
  const other = await placeOrder(site, [{ product_id: mug, variant_id: 0, qty: 1 }], { delivery: 'none' });
  await C.setOrderStatus(t.scope, { order_id: other.order_id, status: 'paid' });
  assert.deepEqual(await SW.submitReview(site, { ...base, order_number: other.order_id, email: buyer.email }), { ok: true }, 'another order is not locked by this one');
});

test('D-A4-040: two identical submits at the same moment save one review and both get the success answer', async () => {
  setFlags(true);
  const t = await tenant();
  const s = await makeStore(t);
  const mug = await product(t, s.id, 'Mug');
  const site = await storeRow(s.id);
  const order = await placeOrder(site, [{ product_id: mug, variant_id: 0, qty: 1 }], { delivery: 'none' });
  await C.setOrderStatus(t.scope, { order_id: order.order_id, status: 'paid' });
  const review = { order_number: order.order_id, email: buyer.email, product_id: mug, rating: 4, title: 'Two', body: 'At once.' };
  const results = await Promise.all([SW.submitReview(site, review), SW.submitReview(site, review)].map((p) => p.then((r) => r, (e) => ({ error: e.message, code: e.code }))));
  assert.deepEqual(results.map((r) => r.ok), [true, true], `both get success: ${JSON.stringify(results)}`);
  assert.equal((await q('SELECT COUNT(*) AS n FROM site_product_reviews'))[0].n, 1, 'one review is saved');
});

test('flag off: the staff product JSON has main\'s keys only, and a flagged POST answers exactly like an unknown route', async () => {
  const t = await tenant();
  const s = await makeStore(t);
  const mug = await product(t, s.id, 'Mug');
  const row = (await t.read(`&site=${s.id}&tab=stores`)).extra;
  // main's site_products columns, then the keys listProducts and getProduct add
  const MAIN_COLUMNS = ['id', 'workspace_id', 'project_id', 'site_id', 'slug', 'name', 'description', 'image_url', 'status', 'price_cents', 'compare_at_cents', 'sku', 'taxable', 'track_stock', 'stock', 'requires_shipping', 'weight_g', 'shipping_profile_id', 'source', 'external_id', 'created_at', 'updated_at', 'archived_at'];
  assert.deepEqual(Object.keys(row.products[0]).sort(), [...MAIN_COLUMNS, 'variants'].sort(), 'the product list has no new key');
  const one = (await t.read(`&site=${s.id}&tab=stores&product=${mug}`)).extra.editProduct;
  assert.deepEqual(Object.keys(one).sort(), [...MAIN_COLUMNS, 'variants', 'media'].sort(), 'the product editor data has no new key');
  assert.equal(row.storeW65, undefined);
  await t.must({ action: 'publish-site', site_id: s.id });
  const missing = await createBrowser(app).post(`/site/${s.slug}/_no_such_route_w65`, { order_number: '1', email: buyer.email, product_id: String(mug), rating: '5' }, UA);
  const flagged = await createBrowser(app).post(`/site/${s.slug}/_review`, { order_number: '1', email: buyer.email, product_id: String(mug), rating: '5' }, UA);
  assert.equal(flagged.statusCode, missing.statusCode, 'the same status as an unknown route');
  assert.equal(flagged.body, missing.body, 'the same body as an unknown route');
  assert.equal(flagged.headers['content-type'], missing.headers['content-type']);
});

function RW_MISMATCH() {
  return 'We could not match that order number and email to a purchase of this product. Check both and try again.';
}
