// test/crm.line-items.test.js — Field quick wins (A) against the test DB: item search over products, the roofing price
// list, template lines, the Field catalog and the spec library; the one-time price list load (twice at once = once);
// "Save to my products" on a typed line; the JSON search action, the GET action allowlist and the app lock (Task 3).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const li = await import('../src/crm/line-items.js');
const catalog = await import('../src/field/catalog.js');
const tpl = await import('../src/crm/estimate-templates.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, b, act, must, scope: { workspaceId, projectId, userId } };
}
async function draftEstimate(a) {
  const c = await a.must('contacts', { action: 'create', name: 'Lee Tester', email: 'lee@example.com' });
  return a.must('payments', { action: 'create-document', kind: 'estimate', contact_id: c.id, title: 'Roof' });
}

test('item search merges all five sources; unpriced sources stay unpriced; chips filter; tenants never mix', async () => {
  const a = await tenant('owner-a@example.com');
  await a.must('payments', { action: 'save-product', name: 'Ridge vent install', price: '12.50', unit: 'lf', taxable: '1' });
  await catalog.seedJumpstart(a.scope);
  await a.must('payments', { action: 'load-starters' });
  await tpl.loadSpecLibrary({ rows: [{ sku_key: 'test-tpo-60', name: 'TPO 60 mil membrane', manufacturer: 'Testco', category: 'membrane', unit: 'sqft', spec_line: 'Test spec line' }] });

  const all = await li.itemSearch(a.scope, { limit: 100 });
  assert.deepEqual([...new Set(all.map((x) => x.source))].sort(), ['catalog', 'pricelist', 'product', 'spec', 'template']);
  const vent = all.find((x) => x.name === 'Ridge vent install');
  assert.deepEqual([vent.source, vent.price_cents, vent.unit, vent.category], ['product', 1250, 'lf', 'flashing']);
  assert.ok(all.filter((x) => x.source === 'catalog').every((x) => x.price_cents === null), 'catalog cost is never a price');

  const tpo = await li.itemSearch(a.scope, { q: 'tpo' });
  assert.equal(tpo.find((x) => x.source === 'pricelist' && /TPO membrane roof/.test(x.name)).price_cents, null, 'the public seed ships unpriced');
  assert.equal(tpo.find((x) => x.source === 'spec').price_cents, null);

  const lines = await li.itemSearch(a.scope, { q: 'dumpster', limit: 100 });
  assert.ok(lines.some((x) => x.source === 'template' && x.price_cents === 70000), 'a priced template line keeps its price');
  const drip = await li.itemSearch(a.scope, { q: 'drip edge at all eaves', limit: 100 });
  assert.equal(drip.find((x) => x.source === 'template').price_cents, null, 'a template line priced 0 has no price');

  const gutters = await li.itemSearch(a.scope, { category: 'gutters', limit: 100 });
  assert.ok(gutters.length && gutters.every((x) => x.category === 'gutters'));

  const b = await tenant('owner-b@example.com');
  assert.ok(!(await li.itemSearch(b.scope, { q: 'ridge vent install' })).some((x) => x.source === 'product'), 'another workspace never sees A\'s products');
});

test('Load roofing price list: the public seed ships unpriced, so the load adds nothing and never invents a price', async () => {
  const a = await tenant('owner-a@example.com');
  assert.deepEqual(await li.priceListState(a.scope), { total: 0, loaded: 0 });
  const [r1, r2] = await Promise.all([li.loadRoofingPriceList(a.scope), li.loadRoofingPriceList(a.scope)]);
  assert.equal(r1.added + r2.added, 0);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_products WHERE project_id=?', [a.projectId])).n), 0);
  assert.deepEqual(await li.priceListState(a.scope), { total: 0, loaded: 0 });
  assert.deepEqual(await li.loadRoofingPriceList(a.scope), { added: 0, skipped: 0, total: 0 });

  const b = await tenant('owner-b@example.com');
  await b.must('payments', { action: 'save-product', name: 'Metal roof, installed', price: '16.00', unit: 'sqft', taxable: '1' });
  assert.deepEqual(await li.loadRoofingPriceList(b.scope), { added: 0, skipped: 0, total: 0 });
  assert.equal(Number((await one('SELECT price_cents FROM crm_products WHERE project_id=? AND name=?', [b.projectId, 'Metal roof, installed'])).price_cents), 1600, 'his own price stays');
});

test('Save to my products: a typed line becomes one product; the same name again reuses it; no price, no product', async () => {
  const a = await tenant('owner-a@example.com');
  const est = await draftEstimate(a);
  const r1 = await a.must('payments', { action: 'add-line', document_id: est.id, description: 'Chimney cricket', unit: 'job', quantity: '1', unit_price: '650', taxable: '1', save_product: '1' });
  const prod = await one('SELECT * FROM crm_products WHERE project_id=? AND name=?', [a.projectId, 'Chimney cricket']);
  assert.ok(prod); assert.equal(Number(prod.price_cents), 65000); assert.equal(prod.unit, 'job');
  assert.equal(r1.product_id, prod.id);
  const r2 = await a.must('payments', { action: 'add-line', document_id: est.id, description: 'Chimney cricket', unit: 'job', quantity: '1', unit_price: '700', save_product: '1' });
  assert.equal(r2.product_id, prod.id);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_products WHERE project_id=?', [a.projectId])).n), 1, 'never a duplicate');
  assert.equal(Number((await one('SELECT price_cents FROM crm_products WHERE id=?', [prod.id])).price_cents), 65000, 'reusing a product never reprices it');
  const r3 = await a.act('payments', { action: 'add-line', document_id: est.id, description: 'Skylight', quantity: '1', save_product: '1' });
  assert.equal(r3.statusCode, 400); assert.match(r3.body, /Type a price/);
  const plain = await a.must('payments', { action: 'add-line', document_id: est.id, description: 'Haul-off', quantity: '1', unit_price: '50' });
  assert.equal(plain.product_id, null, 'without the tick nothing is saved');
});

test('GET item-search answers JSON on crm/payments and field/payments; an undeclared GET action never runs', async () => {
  const a = await tenant('owner-a@example.com');
  await li.loadRoofingPriceList(a.scope);
  const r = await a.b.get(`/crm/payments?format=json&project=${a.projectId}&action=item-search&q=shingle`);
  assert.equal(r.statusCode, 200, r.body);
  const body = r.json();
  assert.ok(Array.isArray(body.items) && body.items.length, 'items');
  assert.equal(body.items[0].name, 'Architectural shingle roof, installed');
  assert.equal(body.items[0].price_cents, null, 'the public seed ships unpriced');
  assert.equal(body.categories.length, 9);
  const chip = (await a.b.get(`/crm/payments?format=json&project=${a.projectId}&action=item-search&cat=flat`)).json();
  assert.ok(chip.items.every((x) => x.category === 'flat'));
  const field = await a.b.get(`/field/payments?format=json&project=${a.projectId}&action=item-search&q=metal`);
  assert.equal(field.statusCode, 200, field.body); assert.ok(field.json().items.some((x) => x.name === 'Metal roof, installed'));
  // Review Focus 2: a hand-typed read_action without the declared action is the normal page, and a write action on GET is dropped.
  const typed = (await a.b.get(`/crm/payments?format=json&project=${a.projectId}&read_action=item-search`)).json();
  assert.equal(typed.items, undefined); assert.ok(typed.extra, 'normal page');
  const est = await draftEstimate(a);
  await a.b.get(`/crm/payments?format=json&project=${a.projectId}&action=add-line&document_id=${est.id}&description=x&unit_price=1`);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_document_lines WHERE document_id=?', [est.id])).n), 0, 'GET never writes');
});

test('locked CRM app: crm/payments item-search is 403, field/payments still answers', async () => {
  const a = await tenant('owner-a@example.com');
  await q("UPDATE workspace_apps SET status='canceled' WHERE workspace_id=? AND app='crm'", [a.workspaceId]);
  const crm = await a.b.get(`/crm/payments?format=json&project=${a.projectId}&action=item-search&q=tpo`);
  assert.equal(crm.statusCode, 403); assert.equal(crm.json().error, 'app_not_enabled');
  const field = await a.b.get(`/field/payments?format=json&project=${a.projectId}&action=item-search&q=tpo`);
  assert.equal(field.statusCode, 200, field.body); assert.ok(field.json().items.length);
});

test('the editor shows the picker and the tick; with the unpriced public seed the price list button stays hidden', async () => {
  const a = await tenant('owner-a@example.com');
  const est = await draftEstimate(a);
  const page = async () => (await a.b.get(`/crm/payments?project=${a.projectId}&tab=estimates&doc=${est.id}`)).body;
  let html = await page();
  assert.match(html, /class="line-picker"/);
  assert.match(html, /data-form="add-line-\d+"/);
  assert.match(html, /name="save_product"/);
  assert.match(html, /line-picker\.js/);
  // The starter price list ships unpriced (price_cents null), so there is nothing priced to load
  // and the load button only appears once a priced seed exists.
  assert.doesNotMatch(html, /Load roofing price list/);
  const res = await a.must('payments', { action: 'load-price-list', document_id: est.id, tab: 'estimates' });
  assert.equal(res.added, 0);
  html = await page();
  assert.doesNotMatch(html, /Load roofing price list/);
});
