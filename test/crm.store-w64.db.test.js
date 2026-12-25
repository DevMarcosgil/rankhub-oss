// test/crm.store-w64.db.test.js - GHL parity W6.4 (pass 3): D-A4-039 product length, width and height, and D-A4-043 the printable
// packing slip for an order. Both behind flags that default off (CRM_STORE_PRODUCT_DIMS, CRM_STORE_PACKING_SLIP). Needs MariaDB:
// TEST_DATABASE_URL=.../rankhub_test_w64c node --test test/crm.store-w64.db.test.js. No payment provider is called; names are fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const C = await import('../src/sites/commerce.js');
const { config } = await import('../src/config.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); setFlags(false); });

const FLAGS = ['storeProductDims', 'storePackingSlip'];
const setFlags = (on) => { for (const f of FLAGS) config.crm[f] = on; };
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `w64c${seq}@example.com`, password: 'longenough123', workspaceName: `W64c ${seq}` });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `w64c-${seq}.example`])).insertId);
  const mk = (uid, pid) => {
    const b = createBrowser(app, { cookie: `rh_session=${session(uid, workspaceId)}` });
    return {
      b, uid, scope: { workspaceId, projectId: pid, userId: uid, admin: true },
      act: (payload) => b.post(`/crm/sites?format=json&project=${pid}`, payload),
      must: async (payload) => { const r = await b.post(`/crm/sites?format=json&project=${pid}`, payload); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json().result; },
      get: (path) => b.get(path),
    };
  };
  return { workspaceId, userId, projectId, owner: mk(userId, projectId), mk };
}
async function makeStore(t, name = 'Shop') {
  const r = await t.owner.must({ action: 'create-site', kind: 'store', name, template_key: 'store-front' });
  // one shipping profile: Kentucky at $5 flat, everywhere else at $12 flat (so a physical item can be ordered)
  const prof = await t.owner.must({ action: 'save-profile', site_id: r.id, name: 'General' });
  const z1 = await t.owner.must({ action: 'save-zone', site_id: r.id, profile_id: prof.id, name: 'Kentucky', regions: 'US-KY' });
  await t.owner.must({ action: 'save-rate', site_id: r.id, zone_id: z1.id, name: 'Local', kind: 'flat', price: '5.00' });
  const z2 = await t.owner.must({ action: 'save-zone', site_id: r.id, profile_id: prof.id, name: 'Rest', regions: '*' });
  await t.owner.must({ action: 'save-rate', site_id: r.id, zone_id: z2.id, name: 'Ground', kind: 'flat', price: '12.00' });
  return { id: r.id };
}
async function product(t, siteId, name, extra = {}) {
  const r = await t.owner.must({ action: 'save-product', site_id: siteId, name, price: '20.00', status: 'active', requires_shipping: '1', ...extra });
  return r.id;
}
const buyer = { name: 'Dana Example', email: 'dana@example.com', phone: '' };
const ADDR = { addr1: '1 Main St', city: 'Richmond', region: 'KY', postal: '40475', country: 'US' };
async function placeOrder(siteRef, items, extra = {}) {
  const site = (await q('SELECT * FROM site_sites WHERE id=?', [siteRef.id]))[0]; // placeOrder takes the full site row
  return C.placeOrder(site, { name: buyer.name, email: buyer.email, phone: buyer.phone, request_key: randomUUID(), items, ship_to: ADDR, ...extra }, { ip: '127.0.0.1', ua: 'test' });
}
const slipPath = (orderId, projectId) => `/crm/sites/packing-slip/${orderId}?project=${projectId}`;

test('flags default off', () => {
  for (const f of FLAGS) assert.equal(config.crm[f], false, `${f} must default off`);
});

// ---------- D-A4-039 ----------
test('D-A4-039: flag off, the dimensions are not saved and the product form has no dimension fields', async () => {
  const t = await tenant();
  const s = await makeStore(t);
  const pid = await product(t, s.id, 'Mug', { length_mm: '120', width_mm: '80', height_mm: '95' });
  const row = (await q('SELECT length_mm, width_mm, height_mm FROM site_products WHERE id=?', [pid]))[0];
  assert.equal(row.length_mm, null, 'flag off: nothing written');
  assert.equal(row.height_mm, null);
  const page = await t.owner.get(`/crm/sites?project=${t.projectId}&site=${s.id}&tab=stores&product=${pid}`);
  assert.equal(page.statusCode, 200);
  assert.ok(!/name="length_mm"/.test(page.body), 'flag off: no length field on the form');
});

test('D-A4-039: flag on, the dimensions are saved and shown on the edit form; a blank value stays empty', async () => {
  setFlags(true);
  const t = await tenant();
  const s = await makeStore(t);
  const pid = await product(t, s.id, 'Mug', { length_mm: '120', width_mm: '80', height_mm: '' });
  const p = await C.getProduct(t.owner.scope, pid);
  assert.equal(Number(p.length_mm), 120);
  assert.equal(Number(p.width_mm), 80);
  assert.equal(p.height_mm, null, 'blank = not given');
  const edit = await t.owner.get(`/crm/sites?project=${t.projectId}&site=${s.id}&tab=stores&product=${pid}`);
  assert.ok(/name="length_mm"[^>]*value="120"/.test(edit.body), 'the edit form shows the saved length');
});

test('D-A4-039: refused values (zero, text, a fraction, too large) save nothing', async () => {
  setFlags(true);
  const t = await tenant();
  const s = await makeStore(t);
  for (const bad of ['0', 'abc', '1.5', '100001']) {
    const r = await t.owner.act({ action: 'save-product', site_id: s.id, name: 'Bad size', price: '5.00', status: 'active', length_mm: bad });
    assert.equal(r.statusCode, 400, `${bad} is refused`);
  }
  assert.equal((await q('SELECT COUNT(*) AS n FROM site_products WHERE workspace_id=? AND name=?', [t.workspaceId, 'Bad size']))[0].n, 0);
});

test('D-A4-039: a saved dimension is kept while the flag is off (saving without the flag does not clear it)', async () => {
  setFlags(true);
  const t = await tenant();
  const s = await makeStore(t);
  const pid = await product(t, s.id, 'Lamp', { length_mm: '300' });
  setFlags(false);
  await product(t, s.id, 'Lamp', { product_id: pid, length_mm: '999' });
  const row = (await q('SELECT length_mm FROM site_products WHERE id=?', [pid]))[0];
  assert.equal(Number(row.length_mm), 300, 'the stored value is kept while the flag is off');
});

test('D-A4-039: tenant isolation: another workspace and another project cannot change a product\'s dimensions', async () => {
  setFlags(true);
  const t = await tenant();
  const s = await makeStore(t);
  const pid = await product(t, s.id, 'Mug', { length_mm: '50' });
  const other = await tenant();
  const r1 = await other.owner.act({ action: 'save-product', product_id: pid, site_id: s.id, name: 'Mug', price: '20.00', status: 'active', length_mm: '70' });
  assert.notEqual(r1.statusCode, 200, 'other workspace refused');
  const p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second', 'second-s.example'])).insertId);
  const r2 = await t.mk(t.userId, p2).act({ action: 'save-product', product_id: pid, site_id: s.id, name: 'Mug', price: '20.00', status: 'active', length_mm: '70' });
  assert.notEqual(r2.statusCode, 200, 'other project refused');
  assert.equal(Number((await q('SELECT length_mm FROM site_products WHERE id=?', [pid]))[0].length_mm), 50);
});

// ---------- D-A4-043 ----------
test('D-A4-043: flag off, the packing slip is a 404 and the orders list has no link', async () => {
  const t = await tenant();
  const s = await makeStore(t);
  const mug = await product(t, s.id, 'Mug');
  const out = await placeOrder(s, [{ product_id: mug, variant_id: 0, qty: 1 }]);
  assert.equal((await t.owner.get(slipPath(out.order_id, t.projectId))).statusCode, 404);
  const page = await t.owner.get(`/crm/sites?project=${t.projectId}&site=${s.id}&tab=stores`);
  assert.ok(!/Packing slip/.test(page.body), 'no packing slip link with the flag off');
});

test('D-A4-043: flag on, the slip lists quantity, SKU, size, weight, the ship-to address and the note; typed text is escaped', async () => {
  setFlags(true);
  const t = await tenant();
  const s = await makeStore(t);
  const mug = await product(t, s.id, '<img src=x onerror=alert(1)> Mug', { sku: 'MUG-<b>1', weight_g: '350', length_mm: '120', width_mm: '80', height_mm: '95' });
  const out = await placeOrder(s, [{ product_id: mug, variant_id: 0, qty: 2 }], { note: 'Leave at the <script>door</script>' });
  const r = await t.owner.get(slipPath(out.order_id, t.projectId));
  assert.equal(r.statusCode, 200, r.body.slice(0, 200));
  assert.match(String(r.headers['content-type']), /text\/html/);
  assert.match(String(r.headers['content-security-policy']), /default-src 'none'/);
  assert.match(r.body, /Packing slip/);
  assert.match(r.body, /1 Main St/);
  assert.match(r.body, /<td class="n">2<\/td>/, 'quantity shown');
  assert.match(r.body, /MUG-&lt;b&gt;1/, 'SKU escaped');
  assert.match(r.body, /120 x 80 x 95 mm/, 'size shown');
  assert.match(r.body, /700 g/, 'weight for the line (350 g x 2)');
  assert.ok(!/<img src=x/.test(r.body) && !/<script>door/.test(r.body), 'no raw markup from typed text');
  assert.match(r.body, /&lt;img src=x onerror=alert\(1\)&gt; Mug/, 'product name escaped');
  assert.match(r.body, /Leave at the &lt;script&gt;door/, 'customer note escaped');
});

test('D-A4-043: needs a signed-in user; another workspace, another project and an unknown order get the refusal', async () => {
  setFlags(true);
  const t = await tenant();
  const s = await makeStore(t);
  const mug = await product(t, s.id, 'Mug');
  const out = await placeOrder(s, [{ product_id: mug, variant_id: 0, qty: 1 }]);
  const anon = createBrowser(app);
  const sign = await anon.get(slipPath(out.order_id, t.projectId)); // the app's login wall answers a browser with a redirect (302) or 401
  assert.ok([302, 401].includes(sign.statusCode), `signed-out visitor refused, got ${sign.statusCode}`);
  assert.ok(!/Packing slip/.test(sign.body), 'no slip for a signed-out visitor');
  const other = await tenant();
  assert.equal((await other.owner.get(slipPath(out.order_id, t.projectId))).statusCode, 404, 'other workspace refused');
  const p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second', 'second-p.example'])).insertId);
  assert.equal((await t.mk(t.userId, p2).get(slipPath(out.order_id, p2))).statusCode, 404, 'other project of the same workspace refused');
  assert.equal((await t.owner.get(slipPath(999999, t.projectId))).statusCode, 404, 'unknown order');
});

test('D-A4-043: the orders list links to the slip with the flag on', async () => {
  setFlags(true);
  const t = await tenant();
  const s = await makeStore(t);
  const mug = await product(t, s.id, 'Mug');
  const out = await placeOrder(s, [{ product_id: mug, variant_id: 0, qty: 1 }]);
  const page = await t.owner.get(`/crm/sites?project=${t.projectId}&site=${s.id}&tab=stores`);
  assert.ok(page.body.includes(`/crm/sites/packing-slip/${out.order_id}?project=${t.projectId}`), 'link to the slip');
});
