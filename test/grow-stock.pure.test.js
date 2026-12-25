// Grow Classic parity — Stock Room + Resource Board (grow/stock, grow/resources):
// the Classic twins of /ros/grow/stock and /ros/grow/resources over the SAME services
// (src/ros/stock-room.js, src/ros/strategy-resources.js, src/field/stock-core.js).
// Pure test: registration, IA presence, gate behaviour without a DB (the owner gate
// answers before any service call), view rendering with fake view models, and the
// pure quantity/forecast math in stock-core.js. DB-backed service behaviour is
// covered by test/ros.stock-room.db.test.js and test/ros.strategy-resources.db.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import ejs from 'ejs';
import path from 'node:path';

process.env.DATABASE_URL = 'mysql://invalid:invalid@127.0.0.1:1/none';
process.env.NODE_ENV = 'test';

const { TOOLKITS } = await import('../src/ia.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');
const stockCore = await import('../src/field/stock-core.js');

// ------------------------------------------------------------- IA + registration
test('ia: grow toolkit carries stock and resources', () => {
  const tk = TOOLKITS.find((t) => t.key === 'grow');
  assert.ok(tk, 'grow toolkit present');
  const slugs = tk.sections.flatMap((s) => s.tools.map((t) => t.slug));
  assert.ok(slugs.includes('stock'), 'stock in grow toolkit');
  assert.ok(slugs.includes('resources'), 'resources in grow toolkit');
});

test('registration: grow/stock and grow/resources handlers are registered', () => {
  assert.ok(getTool('grow/stock'), 'grow/stock registered');
  assert.ok(getTool('grow/resources'), 'grow/resources registered');
});

// ------------------------------------------------------------- gates (no DB needed: gate answers first)
const ctxFor = (query = {}, method = 'GET', user = { id: 7, role: 'owner' }) => ({
  req: { method, query, auth: { kind: 'session', user, workspace: { id: 1 }, internal: false, support: false, impersonator: false }, server: null },
  user, workspace: { id: 1, plan: 'internal' }, plan: {},
  project: { id: 2, name: 'Acme Roofing' }, projects: [{ id: 2 }], input: {}, log: { error() {} },
});

test('gate: no project answers the empty state', async () => {
  const ctx = ctxFor(); ctx.project = null;
  assert.equal((await getTool('grow/stock').handler(ctx)).state, 'empty');
  const ctx2 = ctxFor(); ctx2.project = null;
  assert.equal((await getTool('grow/resources').handler(ctx2)).state, 'empty');
});

test('gate: a non-owner session is refused before any service call', async () => {
  for (const key of ['grow/stock', 'grow/resources']) {
    const vm = await getTool(key).handler(ctxFor({}, 'GET', { id: 9, role: 'member' }));
    assert.equal(vm.state, 'error', `${key} refuses non-owner`);
    assert.match(vm.message || '', /owner/i, `${key} names the owner gate`);
  }
});

test('gate: an internal/support session is not a direct owner', async () => {
  const ctx = ctxFor();
  ctx.req.auth.internal = true;
  const vm = await getTool('grow/stock').handler(ctx);
  assert.equal(vm.state, 'error');
  assert.match(vm.message || '', /owner/i);
});

// ------------------------------------------------------------- pure forecast / quantity math (stock-core)
test('stock-core: qtyMilli and fmtQty round-trip thousandths', () => {
  assert.equal(stockCore.qtyMilli('2.5'), 2500n);
  assert.equal(stockCore.qtyMilli('0.001'), 1n);
  assert.equal(stockCore.fmtQty(2500n), '2.5');
  assert.equal(stockCore.fmtQty(2000n), '2');
  assert.equal(stockCore.fmtQty(1n), '0.001');
});

test('stock-core: restockLines flags never-counted items instead of zeroing them', () => {
  const lines = stockCore.restockLines(
    [{ item_id: 1, target_milli: 10000n }, { item_id: 2, target_milli: 5000n }],
    new Map([[1, 4000n]]),
  );
  assert.equal(lines[0].short_milli, 6000n, 'shortfall = target - on hand');
  assert.equal(lines[0].no_count, false);
  assert.equal(lines[1].no_count, true, 'uncounted item is flagged, not treated as zero');
  assert.equal(lines[1].short_milli, 0n);
});

test('stock-core: countAdjustment moves Books only by the total gap', () => {
  const r = stockCore.countAdjustment(12000n, 10000n, 15000n, 2000n);
  assert.equal(r.delta, 2000n);
  assert.equal(r.booksReason, 'lost');
  assert.equal(r.booksQty, 1000n);
});

// ------------------------------------------------------------- views
const viewBase = { project: { id: 2 }, query: {}, asset: (s) => s, tool: { title: 'Grow', slug: 'stock', inputs: [] }, toolPath: () => '/grow/stock', toolkit: { key: 'grow' }, input: {}, icon: () => '', tr: (s) => s, auth: { user: { role: 'owner' } } };

const stockView = {
  name: 'Acme Roofing', revision: 3, today: '2026-12-20',
  summary: { items: 1, shortages: 1, suggestions: 1, openOrders: 1, lateOrders: 1, incomingCostCents: '4500' },
  suggestedCostCents: '9000', unpriced: 0, before: null,
  items: [{
    id: 5, key: 'stock:5', name: 'TPO membrane', sku: 'TPO-60', unit: 'roll', group: 'inventory', local: true,
    onHand: '4', minimum: '2', held: '1', needed: '3', available: '3', onHandMilli: '4000', paused: false, low: true, overbooked: false,
    used: '6', leadDemand: '1', target: '9', trigger: '6', incoming: '2', drafted: '0', shortage: '1', suggested: '6',
    estimatedArrival: '2026-12-27', suggestedCostCents: '9000', onHandCostCents: '6000', late: 1, split: false,
    source: { supplier: 'ABC Supply', supplierSku: 'ABC-TPO60', unitCostCents: '1500', leadDays: 7, reviewDays: 7, pack: '1', minimumOrder: '2' },
    allocations: [{ id: 11, key: 'stock:5', territory: 'Richmond', name: 'TPO membrane', unit: 'roll', quantity: '1', status: 'active', note: 'Job 26-198', canFill: false, canUse: true, issue: '' }],
  }],
  orders: [{
    id: 21, itemId: 5, supplier: 'ABC Supply', supplierSku: 'ABC-TPO60', reference: 'PO-100', status: 'partial',
    orderedOn: '2026-12-10', expected: '2026-12-15', quantity: '10', received: '4', remaining: '6',
    unitCostCents: '1500', totalCostCents: '15000', receivedCostCents: '6000', openCostCents: '9000', late: true, name: 'TPO membrane', unit: 'roll',
  }],
  closed: [],
  suppliers: [{ name: 'ABC Supply', items: 1, late: 1, onHandCostCents: '6000', suggestedCostCents: '9000', draftCostCents: '0', incomingCostCents: '9000' }],
  history: [{ revision: 3, key: 'stock:5', action: 'receive', actorId: 7, at: '2026-12-18T10:00:00.000Z', delta: '4', orderId: 21, detail: 'ABC Supply', territory: null, reference: 'RCPT-1', date: '2026-12-18', quantity: '4', costCents: '6000' }],
};

test('stock view: supplier sources, receiving, forecast and journal render', async () => {
  const html = await ejs.renderFile(path.resolve('views/tools/grow-stock.ejs'), { ...viewBase, vm: { state: 'ok', extra: { view: stockView } } }, { views: [path.resolve('views')] });
  assert.match(html, /ABC Supply/, 'supplier source');
  assert.match(html, /ABC-TPO60/, 'supplier SKU');
  assert.match(html, /Receive a delivery/, 'receiving form');
  assert.match(html, /name="action" value="receive"/, 'receive action');
  assert.match(html, /Late/, 'late flag');
  assert.match(html, /Reorder review/, 'forecast section');
  assert.match(html, /Lead time demand/, 'forecast lead demand');
  assert.match(html, /Stock history/, 'change journal');
  assert.match(html, /RCPT-1/, 'journal receipt reference');
  assert.match(html, /name="action" value="supplier"/, 'supplier terms form');
  assert.match(html, /name="action" value="draft"/, 'draft order form');
});

const resView = {
  name: 'Acme Roofing', revision: 2, books: true, suggestions: ['Richmond', 'Lexington'],
  people: [{ key: 'user:7', name: 'Workspace Owner', group: 'people', available: '1', availableMilli: '1000', onHand: '1', onHandMilli: '1000', held: '0', needed: '0', minimum: '0', skills: 'Estimating', paused: false, blocked: '', local: false, source: 'Team', sku: '', locations: [] }],
  equipment: [{ key: 'equip:3', name: 'TPO welder', group: 'equipment', available: '1', availableMilli: '1000', onHand: '1', onHandMilli: '1000', held: '0', needed: '0', minimum: '0', skills: '', paused: false, blocked: '', local: false, source: 'Fleet', sku: '', locations: [] }],
  inventory: [{ key: 'stock:5', name: 'TPO membrane', group: 'inventory', available: '3', availableMilli: '3000', onHand: '4', onHandMilli: '4000', held: '1', needed: '3', minimum: '2', skills: '', paused: false, blocked: '', local: true, source: '', sku: 'TPO-60', locations: [], low: true, restock: '1' }],
  allocations: [{ id: 11, key: 'stock:5', territory: 'Richmond', name: 'TPO membrane', unit: 'roll', quantity: '1', status: 'active', note: '', createdAt: '2026-12-18', closedAt: null, canFill: false, canUse: true, issue: '' }],
  territories: [{ name: 'Richmond', people: 1, equipment: 0, inventory: 1, shortages: 0 }],
  shortages: [{ key: 'stock:5', name: 'TPO membrane', reason: 'At reorder point' }],
  history: [], changes: [{ name: 'TPO membrane', unit: 'roll', action: 'receive', delta: '4', createdAt: '2026-12-18' }],
};

test('resources view: coverage by area, groups and allocation editing render', async () => {
  const html = await ejs.renderFile(path.resolve('views/tools/grow-resources.ejs'), { ...viewBase, vm: { state: 'ok', extra: { view: resView, coverage: new Map() } } }, { views: [path.resolve('views')] });
  assert.match(html, /Territory coverage/, 'coverage by area section');
  assert.match(html, /Richmond/, 'coverage territory');
  assert.match(html, /TPO welder/, 'gear group');
  assert.match(html, /Workspace Owner/, 'crew group');
  assert.match(html, /name="action" value="use"/, 'allocation use action');
  assert.match(html, /name="action" value="release"/, 'allocation release action');
  assert.match(html, /name="action" value="visit"/, 'visit reservation');
  assert.match(html, /name="action" value="profile"/, 'availability editing');
});
