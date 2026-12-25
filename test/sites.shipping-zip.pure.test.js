import { identity as tr } from '../src/i18n.js';
// D-A3-112: the real native-store quote and checkout code, with a synthetic DB and inert payment adapter.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as modules from 'node:module';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import ejs from 'ejs';
import { cleanRegions, matchZone, quoteShipping } from '../src/sites/store-rules.js';

const zone = (regions, id) => ({ id, regions });
const rate = (zone_id, price_cents, name) => ({ zone_id, price_cents, name, min_total_cents: 0, min_weight_g: 0 });
const OPTIONS = { zipZones: true };
const KY = { country: 'US', region: 'KY', postal: '40509' };
const feature = { crm: { siteShippingZipZones: true } };

test('qualified zone rules are bounded, exact-only, and cannot mix with broader fallback rules', () => {
  assert.equal(cleanRegions(' us-ky:40509 , us:06460 ', OPTIONS), 'US-KY:40509,US:06460');
  assert.equal(cleanRegions('us-ky, us, *'), 'US-KY,US,*');
  for (const bad of ['US:0646*', 'US:06460-06469', 'US:064600001', 'US-KY:40509,*', 'US:40509,US', 'CA-ON:M5V2T6', 'US-123:06460']) {
    assert.throws(() => cleanRegions(bad, OPTIONS), /use only US ZIP rules/);
  }
  assert.throws(() => cleanRegions(Array(42).fill('US-KY:40509').join(','), OPTIONS), /500 characters/);
  assert.throws(() => cleanRegions('US-KY:40509'), /not enabled/);
});

test('exact state+ZIP beats US+ZIP; leading-zero and ZIP+4 match without widening', () => {
  const zones = [zone('*', 1), zone('US', 2), zone('US-KY', 3), zone('US:06460', 4), zone('US-KY:06460', 5)];
  assert.equal(matchZone(zones, 'US', 'KY', { ...OPTIONS, postal: '06460-0001' }).id, 5);
  assert.equal(matchZone(zones, 'US', 'TN', { ...OPTIONS, postal: '06460' }).id, 4);
  assert.equal(matchZone(zones, 'US', 'TN', { ...OPTIONS, postal: '6460' }).id, 2);
  for (const postal of ['', '06460-', '064600001', '06460-0001 other']) assert.equal(matchZone(zones, 'US', 'KY', { ...OPTIONS, postal }).id, 3);
  assert.equal(matchZone(zones, 'CA', 'KY', { ...OPTIONS, postal: '06460' }).id, 1);
  assert.equal(matchZone(zones, 'US', 'KY', { postal: '06460' }).id, 3);
  assert.equal(matchZone([zone('*,US:40509', 6)], 'US', 'KY', { ...OPTIONS, postal: '40508' }), null, 'a malformed stored mix must not widen');
});

test('an eligible ZIP zone does not fall through to a cheaper broad rate when no rate fits', () => {
  const zones = [{ regions: 'US-KY', rates: [rate(1, 500, 'State')] }, { regions: 'US-KY:40509', rates: [{ ...rate(2, 900, 'Local'), min_weight_g: 401 }] }];
  const groups = [{ zones, subtotal_cents: 1000, weight_g: 400 }];
  assert.deepEqual(quoteShipping(groups, KY, OPTIONS), { error: 'No shipping rate fits this order' });
  assert.deepEqual(quoteShipping(groups, { ...KY, postal: '40508' }, OPTIONS), { cents: 500, label: 'State' });
});

test('store shipping settings describe and offer the flagged input and preserve existing qualifiers', () => {
  const template = readFileSync(new URL('../views/tools/crm-sites-extra.ejs', import.meta.url), 'utf8');
  const render = (on) => ejs.render(template, { tr, x: { mode: 'site', site: { id: 7, kind: 'store' }, products: [], orders: [], carriers: [], upsells: [],
    shipping: [{ id: 11, name: 'Default', zones: [{ id: 13, name: 'Delivery', regions: 'US-KY:40509', rates: [] }] }], siteShippingZipZones: on }, base: '/crm/sites', pid: 8, hidden: (action, extra) => `<input value="${action}">${extra}` });
  const off = render(false);
  assert.doesNotMatch(off, /ZIP\+4|Edit zone|Regions or ZIP rules/);
  const on = render(true);
  assert.match(on, /ZIP\+4 matches its first five digits/);
  assert.match(on, /Edit zone/);
  assert.match(on, /name="zone_id" value="13"/);
  assert.match(on, /name="regions" required maxlength="500" value="US-KY:40509"/);
});

const site = { id: 7, workspace_id: 8, project_id: 9, name: 'Fixture store', slug: 'fixture' };
const scope = { workspaceId: 8, projectId: 9, userId: 2 };
const addr = { ...KY, addr1: '1 Test Street', city: 'Lexington' };
const key = Symbol.for('rankhub.synthetic.shipping-zip');
const records = { writes: [], invoiceLines: [], stock: 10, calls: [], order: null };
const products = [
  { id: 1, name: 'Fixture A', price_cents: 1200, requires_shipping: 1, weight_g: 100, shipping_profile_id: 11, track_stock: 1, stock: 10 },
  { id: 2, name: 'Fixture B', price_cents: 1800, requires_shipping: 1, weight_g: 100, shipping_profile_id: 12 },
];
const profiles = [{ id: 11, is_default: 1 }, { id: 12 }];
const zones = [{ id: 13, profile_id: 11, regions: 'US-KY' }, { id: 14, profile_id: 11, regions: 'US-KY:40509' }, { id: 15, profile_id: 12, regions: 'US-KY:40509' }];
const rates = [rate(13, 800, 'Kentucky'), rate(14, 300, 'Local A'), rate(15, 500, 'Local B'), rate(16, 1, 'Foreign')];
let selectedZone;
const statement = (sql, name) => sql.includes(name);
const readAll = async (sql, params) => {
  assert.deepEqual(params.slice(0, 2), [8, 9], 'every pricing lookup scopes workspace and project');
  records.calls.push(sql);
  if (statement(sql, 'site_products')) { assert.equal(params[2], 7); return products.filter((p) => params.slice(3).includes(p.id)); }
  if (statement(sql, 'site_product_variants') || statement(sql, 'site_upsells')) return [];
  if (statement(sql, 'site_shipping_profiles')) return profiles;
  if (statement(sql, 'site_shipping_zones')) {
    assert.match(sql, /ORDER BY position, id/);
    return zones; // A foreign zone is never returned by the scoped fixture.
  }
  if (statement(sql, 'site_shipping_rates')) return rates;
  assert.fail('Unexpected SQL query: ' + sql);
};
const db = {
  all: readAll,
  get: async (sql, params) => {
    if (statement(sql, 'site_shipping_profiles')) { assert.deepEqual(params, [11, 8, 9]); return { id: 11 }; }
    if (statement(sql, 'site_shipping_zones WHERE id')) { assert.deepEqual(params, [14, 11, 8, 9]); return selectedZone; }
    if (statement(sql, 'COUNT(*)') && statement(sql, 'site_shipping_zones')) { assert.deepEqual(params, [11, 8, 9]); return { n: 2 }; }
    if (statement(sql, 'crm_contacts')) { assert.deepEqual(params, [9, 'buyer@example.test', 8]); return { id: 5 }; }
    assert.fail('Unexpected transaction lookup: ' + sql);
  },
  run: async (sql, params) => {
    records.writes.push({ sql, params });
    if (statement(sql, 'UPDATE site_products')) { assert.deepEqual(params, [2, 1, 8, 9, 2]); records.stock -= 2; }
    else if (statement(sql, 'INSERT INTO site_orders')) records.order = { id: 21, key: params[5], total_cents: params[8] };
    else if (!statement(sql, 'site_order_items') && !statement(sql, 'site_shipping_zones')) assert.fail('Unexpected write: ' + sql);
    return { insertId: 21, affectedRows: 1 };
  },
};
const fixture = {
  config: feature,
  q: async (sql, params) => {
    if (statement(sql, 'UPDATE site_orders')) { assert.deepEqual(params, [18, 21, 8, 9]); records.writes.push({ sql, params }); return { affectedRows: 1 }; }
    return readAll(sql, params);
  },
  one: async (sql, params) => {
    assert.match(sql, /WHERE site_id=\? AND request_key=\? AND workspace_id=\? AND project_id=\?/);
    assert.deepEqual([params[0], ...params.slice(2)], [7, 8, 9]);
    return records.order?.key === params[1] ? records.order : null;
  },
  tx: async (f) => f(db),
  idOf: Number,
  fail: (status, message) => { throw Object.assign(new Error(message), { status }); },
  activity: async () => {},
  createDocument: async (sc) => { assert.deepEqual(sc, { workspaceId: 8, projectId: 9, userId: null }); return { id: 18 }; },
  addLine: async (_sc, item) => records.invoiceLines.push(item),
  finalize: async () => ({ number: 'FIXTURE' }),
  recordEvent: async () => {},
  visitorHash: () => '',
  deviceOf: () => '',
  startPayment: async () => null, // No connection, charge, email, or provider lookup.
};
const files = new Map([
  ['../db.js', ['q', 'one']], ['../config.js', ['config']], ['../util/safe-fetch.js', ['safeFetch']],
  ['../crm/store.js', ['tx', 'fail', 'idOf', 'activity', 'createContact']],
  ['../crm/payments.js', ['createDocument', 'addLine', 'finalize']],
  ['./store.js', ['ownedSite', 'parseSettings']], ['./store-w65-rules.js', []], ['./store-w65.js', ['ratingsFor']],
  ['./carriers.js', ['cleanCarrier', 'adapterFor', 'carrierStatus']],
  ['./pay-adapter.js', ['startPayment']], ['./analytics.js', ['recordEvent', 'visitorHash', 'deviceOf']],
]);
async function loadCommerce() {
  globalThis[key] = fixture;
  const importer = new URL('../src/sites/commerce.js', import.meta.url).href;
  const hooks = modules.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL !== importer || !files.has(specifier)) return nextResolve(specifier, context);
      const source = files.get(specifier).map((id) => `export const ${id} = globalThis[Symbol.for('rankhub.synthetic.shipping-zip')].${id};`).join('\n') + `\n// ${specifier}`;
      return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
    },
  });
  try { return await import(importer); }
  finally { hooks.deregister(); delete globalThis[key]; }
}

test('the real admin write, cart quote, and final order use scoped ZIP rules and reject outside destinations before side effects', { skip: typeof modules.registerHooks !== 'function' }, async () => {
  const C = await loadCommerce();
  const item = { product_id: 1, qty: 2 };
  const items = [item, { product_id: 2, qty: 1 }];
  feature.crm.siteShippingZipZones = false;
  await assert.rejects(C.saveZone(scope, { profile_id: 11, name: 'ZIP only', regions: 'US-KY:40509' }), /not enabled/);
  selectedZone = { regions: 'US-KY:40509' };
  await assert.rejects(C.saveZone(scope, { profile_id: 11, zone_id: 14, name: 'Bad conversion', regions: 'US-KY' }), /before changing this zone/);
  assert.equal(records.writes.length, 0);
  assert.deepEqual((await C.quoteCart(site, [item], addr)).shipping, { cents: 800, label: 'Kentucky' });
  assert.deepEqual((await C.quoteCart(site, items, addr)).shipping, { error: 'We do not ship to that address' });

  feature.crm.siteShippingZipZones = true;
  await C.saveZone(scope, { profile_id: 11, name: 'ZIP only', regions: 'us-ky:40509' });
  assert.deepEqual(records.writes.pop().params, [8, 9, 11, 'ZIP only', 'US-KY:40509', 2]);
  await C.saveZone(scope, { profile_id: 11, zone_id: 14, name: 'ZIP only', regions: 'us-ky:40509,US-KY:40508' });
  assert.deepEqual(records.writes.pop().params, ['ZIP only', 'US-KY:40509,US-KY:40508', 14, 11, 8, 9]);

  const input = { name: 'Synthetic buyer', email: 'buyer@example.test', request_key: randomUUID(), items, ship_to: { ...addr, postal: '40509-0001' } };
  assert.deepEqual((await C.quoteCart(site, items, input.ship_to)).shipping, { cents: 800, label: 'Local A + Local B' });
  const rejected = { ...addr, postal: '40508' };
  assert.deepEqual((await C.quoteCart(site, items, rejected)).shipping, { error: 'We do not ship to that address' });
  await assert.rejects(C.placeOrder(site, { ...input, ship_to: rejected }), { status: 400, message: 'We do not ship to that address' });
  assert.equal(records.stock, 10);
  assert.equal(records.writes.length, 0);
  assert.deepEqual(records.invoiceLines, []);

  const order = await C.placeOrder(site, input);
  assert.deepEqual(order, { ok: true, order_id: 21, total_cents: 5000, invoice: 'FIXTURE', pay_url: null });
  assert.equal(records.stock, 8);
  const savedOrder = records.writes.find(({ sql }) => statement(sql, 'INSERT INTO site_orders')).params;
  assert.deepEqual(savedOrder.slice(6, 10), [4200, 800, 5000, 'Local A + Local B']);
  assert.deepEqual(records.invoiceLines.at(-1), { document_id: 18, description: 'Shipping: Local A + Local B', quantity: '1', unit_price: '8.00', unit: 'each', taxable: '0' });
  const writes = records.writes.length;
  assert.deepEqual(await C.placeOrder(site, input), { ok: true, order_id: 21, total_cents: 5000, replay: true });
  assert.equal(records.writes.length, writes, 'retry must not create a new order, invoice, or stock change');
});
