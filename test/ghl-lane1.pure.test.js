import { identity as tr } from '../src/i18n.js';
// test/ghl-lane1.pure.test.js - no database, no network. GHL parity build plan, Lane 1 (Payments and store on Stripe):
// the order pricing rules for countries and tax zones, the notification text rules, the CSV date reader, and that every Payments
// page part renders from plain data (a template that throws would only show up on a live click otherwise).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ejs from 'ejs';
const om = await import('../src/crm/order-math.js');
const prefs = await import('../src/crm/pay-prefs.js');
const imp = await import('../src/crm/pay-import.js');
const lists = await import('../src/crm/pay-lists.js');
const online = await import('../src/tools/crm-payments-online.js');

const item = (cents, taxable = 1) => ({ description: 'Gadget', quantity_milli: 1000n, unit_price_cents: BigInt(cents), taxable, product_id: 1 });

// ------------------------------------------------------------------------------------------------ countries and tax zones
test('region lists: US zones take state codes, another country takes region codes, * takes the whole country', () => {
  assert.deepEqual(om.parseStates('ky, tn  oh'), ['KY', 'OH', 'TN']);
  assert.deepEqual(om.parseStates('*', 'CA'), ['*']);
  assert.deepEqual(om.parseStates('on qc', 'ca'), ['ON', 'QC']);
  assert.deepEqual(om.parseStates('bc-1', 'GB'), ['BC-1']);
  assert.throws(() => om.parseStates('ZZ'), /two-letter state code/);
  assert.throws(() => om.parseStates('', 'CA'), /region code/);
  assert.throws(() => om.parseStates('bad!', 'CA'), /not a region code/);
  assert.throws(() => om.parseStates('toolongregion', 'CA'), /not a region code/);
  assert.equal(om.countryCode('ca'), 'CA'); assert.equal(om.countryCode(''), 'US'); assert.equal(om.countryCode(undefined), 'US');
  assert.equal(om.countryCode('USA'), ''); assert.equal(om.countryCode('1a'), '');
});
test('a shipping zone only serves its own country', () => {
  const zones = [{ id: 1, name: 'US', country: 'US', states: '*', active: 1, position: 0 }, { id: 2, name: 'CA', country: 'CA', states: 'ON,QC', active: 1, position: 1 }, { id: 3, name: 'old', states: 'KY', active: 1, position: 0 }];
  assert.equal(om.zoneFor(zones, 'OH', 'US').name, 'US');
  assert.equal(om.zoneFor(zones, 'ON', 'CA').name, 'CA');
  assert.equal(om.zoneFor(zones, 'BC', 'CA'), null);
  assert.equal(om.zoneFor(zones, 'ON', 'US').name, 'US', 'a Canadian region code is not a US state');
  assert.equal(om.zoneFor([{ id: 3, name: 'old', states: 'KY', active: 1, position: 0 }], 'KY', 'US').name, 'old', 'a zone saved before countries existed is a US zone');
  assert.equal(om.zoneFor([{ ...zones[0], active: 0 }], 'OH', 'US'), null);
});
test('tax rate order: the US state rate, then the first tax zone covering the place, then the project rate', () => {
  const regions = [{ state: 'KY', rate_bp: 600, active: 1 }];
  const taxZones = [{ id: 1, country: 'US', regions: 'KY,TN', rate_bp: 900, active: 1, position: 0 }, { id: 2, country: 'US', regions: 'TN,GA', rate_bp: 700, active: 1, position: 1 },
    { id: 3, country: 'CA', regions: '*', rate_bp: 500, active: 1, position: 0 }, { id: 4, country: 'US', regions: 'AL', rate_bp: 100, active: 0, position: 0 }];
  const r = (state, country, delivery = 'ship') => om.rateFor({ regions, taxZones, state, country, delivery, defaultRateBp: 400 });
  assert.equal(r('KY', 'US'), 600, 'the per-state rate beats a zone');
  assert.equal(r('TN', 'US'), 900, 'the lowest-position zone that covers TN');
  assert.equal(r('GA', 'US'), 700);
  assert.equal(r('OH', 'US'), 400, 'no region and no zone');
  assert.equal(r('AL', 'US'), 400, 'a zone that is off is ignored');
  assert.equal(r('ON', 'CA'), 500, '* covers the whole country');
  assert.equal(r('KY', 'CA'), 500, 'a US state rate never applies to another country');
  assert.equal(r('XX', 'FR'), 400);
  assert.equal(r('TN', 'US', 'pickup'), 400, 'pickup uses the project rate');
  assert.equal(r('', 'US', 'none'), 400);
  assert.equal(om.rateFor({ state: 'TN', delivery: 'ship', defaultRateBp: 250 }), 250, 'no regions and no zones at all');
});
test('pricing a shipped order outside the US: its zone sets the shipping and its tax zone sets the tax, to the cent', () => {
  const zones = [{ id: 1, name: 'US', country: 'US', states: '*', flat_rate_cents: 800, free_over_cents: null, active: 1, position: 0 }, { id: 2, name: 'Canada', country: 'CA', states: 'ON', flat_rate_cents: 1500, free_over_cents: 20000, active: 1, position: 1 }];
  const taxZones = [{ id: 1, country: 'CA', regions: '*', rate_bp: 1300, active: 1, position: 0 }];
  const base = { items: [item(10000)], delivery: 'ship', store: { shipping_enabled: 1, tax_on_shipping: 0 }, zones, regions: [], taxZones, fees: [], defaultRateBp: 400 };
  const ca = om.priceOrder({ ...base, state: 'on', country: 'CA' });
  assert.equal(ca.shipping, 1500n); assert.equal(ca.tax, 1300n); assert.equal(ca.total, 10000n + 1500n + 1300n); assert.equal(ca.country, 'CA'); assert.equal(ca.state, 'ON'); assert.equal(ca.rate_bp, 1300);
  const free = om.priceOrder({ ...base, items: [item(25000)], state: 'ON', country: 'CA' });
  assert.equal(free.shipping, 0n, 'free over $200.00'); assert.equal(free.tax, 3250n);
  const us = om.priceOrder({ ...base, state: 'OH' });
  assert.equal(us.shipping, 800n); assert.equal(us.tax, 400n); assert.equal(us.country, 'US', 'the old call with no country still prices as US');
  assert.throws(() => om.priceOrder({ ...base, state: 'BC', country: 'CA' }), /do not ship to BC, CA/);
  assert.throws(() => om.priceOrder({ ...base, state: '', delivery: 'ship' }), /Choose the state to ship to/);
  assert.throws(() => om.priceOrder({ ...base, state: 'ON', country: 'CAN' }), /two-letter country/);
  const noRegion = om.priceOrder({ ...base, zones: [{ ...zones[1], states: '*' }], state: '', country: 'CA' });
  assert.equal(noRegion.shipping, 1500n, 'a whole-country zone does not need a region');
});

// ------------------------------------------------------------------------------------------------ notification text
test('notification markers: a marker is filled, an unknown or empty one disappears, and the other text is left alone', () => {
  assert.equal(prefs.fill('Hi {first_name}, order {order_number}!{nothing}', { first_name: 'Pat', order_number: 'ORD-1' }), 'Hi Pat, order ORD-1!');
  assert.equal(prefs.fill('{a}{b}', { a: 0, b: null }), '0');
  assert.equal(prefs.fill('<b>{first_name}</b> $5 {not a marker}', { first_name: '<i>' }), '<b><i></b> $5 {not a marker}', 'plain text: nothing is escaped or interpreted');
  assert.equal(prefs.fill(undefined, {}), '');
});
test('tax wording: separate or included, nothing when there is no tax', () => {
  assert.equal(prefs.taxLine({ tax_display: 'separate' }, '$6.00'), 'Tax: $6.00.');
  assert.equal(prefs.taxLine({ tax_display: 'included' }, '$6.00'), 'Includes tax of $6.00.');
  assert.equal(prefs.taxLine({ tax_display: 'included' }, ''), '');
});
test('every notification lists exactly the markers its own text uses, so the settings screen never promises one that is not filled', () => {
  assert.deepEqual(prefs.CUSTOMER_EVENT_KEYS, ['payment_received', 'order_confirmed', 'order_fulfilled', 'gift_card', 'text_to_pay']);
  for (const e of prefs.CUSTOMER_EVENTS) {
    const used = new Set([...(e.subject + e.body).matchAll(/\{([a-z_]+)\}/g)].map((m) => m[1]));
    for (const u of used) assert.ok(e.vars.includes(u), `${e.key} uses {${u}} but does not list it`);
    for (const v of e.vars) assert.ok(/^[a-z_]+$/.test(v), `${e.key}: ${v}`);
    assert.ok(e.label && e.subject && e.body, e.key);
  }
  assert.deepEqual(prefs.CUSTOMER_EVENTS.filter((e) => e.receipt).map((e) => e.key), ['payment_received', 'order_confirmed'], 'only the two receipts follow the Receipts switch');
  assert.deepEqual(prefs.TEAM_EVENT_KEYS, ['order_paid', 'invoice_paid', 'refund', 'abandoned']);
});

// ------------------------------------------------------------------------------------------------ CSV and list helpers
test('CSV dates: ISO, US month/day/year and two-digit years are read; anything else is a named problem, never a guess', () => {
  assert.equal(imp.dayOf('2026-10-30'), '2026-10-30'); assert.equal(imp.dayOf('2026-10-30T12:00:00Z'), '2026-10-30');
  assert.equal(imp.dayOf('10/30/2026'), '2026-10-30'); assert.equal(imp.dayOf('9/2/25'), '2025-09-02'); assert.equal(imp.dayOf(''), null); assert.equal(imp.dayOf(null), null);
  for (const bad of ['13/45/2025', '2026-02-30', 'yesterday', '30.10.2026']) assert.throws(() => imp.dayOf(bad), (e) => e.crm && /date/.test(e.message), bad);
  assert.equal(imp.dayOf('2024-02-29'), '2024-02-29'); assert.throws(() => imp.dayOf('2025-02-29'), /not a real date/);
  assert.deepEqual(imp.IMPORT_KINDS, ['products', 'orders', 'transactions', 'invoices']); assert.equal(imp.MAX_IMPORT_ROWS, 1000);
});
test('list filters: text matches any named field case-insensitively, a value filter ignores a value that is not on the list', () => {
  const rows = [{ n: 'Roof repair', who: 'Pat Lee', status: 'draft' }, { n: 'Gutter job', who: 'Sam Ray', status: 'issued' }];
  assert.equal(lists.textFilter(rows, 'ROOF', ['n']).length, 1); assert.equal(lists.textFilter(rows, 'sam', ['n', 'who']).length, 1);
  assert.equal(lists.textFilter(rows, '  ', ['n']).length, 2); assert.equal(lists.textFilter(rows, undefined, ['n']).length, 2); assert.equal(lists.textFilter(rows, 'zzz', ['n']).length, 0);
  assert.equal(lists.valueFilter(rows, 'status', 'draft', ['draft', 'issued']).length, 1); assert.equal(lists.valueFilter(rows, 'status', 'bogus', ['draft', 'issued']).length, 2);
  assert.equal(lists.clean('  x'.padEnd(200, 'y')).length, 60);
  assert.deepEqual(lists.ABANDONED_VIEWS.map(([k]) => k), ['', 'unpaid', 'recovered', 'canceled']);
});
test('the Payments page lists the new tab and gates the new settings to owners and admins', () => {
  assert.ok(online.ONLINE_TABS.some(([k, l]) => k === 'abandoned' && l === 'Abandoned checkouts'));
  assert.ok(online.ONLINE_TAB_KEYS.has('abandoned'));
  for (const a of ['save-pay-prefs', 'save-notify-template', 'save-team-notify', 'save-tax-zone', 'remove-tax-zone']) assert.ok(online.ONLINE_OWNER.has(a), a);
  assert.ok(!online.ONLINE_OWNER.has('import-csv'), 'importing history needs money.edit like the other writes, not admin');
  assert.ok(online.ONLINE_STAY.has('import-csv'), 'the import summary is shown on the same page');
  for (const a of ['save-pay-prefs', 'save-notify-template', 'save-team-notify', 'save-tax-zone', 'remove-tax-zone', 'import-csv']) assert.ok(online.ONLINE_DONE[a], a);
});

// ------------------------------------------------------------------------------------------------ the templates render
const money = (c) => `$${(Number(c) / 100).toFixed(2)}`;
const dollars = (c) => (Number(c) / 100).toFixed(2);
const render = (part, x, extra = {}) => ejs.render(fs.readFileSync('views/tools/crm-payments-lane1.ejs', 'utf8'), { tr, part, x, base: '/crm/payments', pid: 7, hidden: '<input type="hidden" name="project" value="7">', money, dollars, ...extra },
  { filename: 'views/tools/crm-payments-lane1.ejs' });
const X = {
  canManage: true, canEdit: true, gateway: { ready: false, reason: 'No Stripe keys are saved for this project' },
  abandoned: [{ id: 1, number: 'ORD-0001', contact_name: 'Pat <script>', contact_email: 'pat@example.com', total_cents: 1000, created_at: new Date('2026-10-01T10:00:00Z'), abandoned_at: new Date('2026-10-01T12:00:00Z'), status: 'pending' }],
  abandonedTotals: { unpaid: { n: 1, cents: 1000 }, recovered: { n: 0, cents: 0 }, canceled: { n: 0, cents: 0 } }, abandonedViews: lists.ABANDONED_VIEWS, abandonMinutes: 60, filters: { view: '', q: '' },
  storeCfg: { taxZones: [{ id: 3, name: 'Canada', country: 'CA', regions: '*', rate_bp: 500, position: 0, active: 1 }] },
  prefs: { receipts_enabled: 1, receipt_footer: '', tax_display: 'separate', team_user_ids: '', team_events: 'order_paid,refund' },
  notifyTemplates: prefs.CUSTOMER_EVENTS.map((e) => ({ ...e, enabled: true, custom_subject: '', custom_body: '' })), teamChoices: [{ id: 1, name: 'Owner', email: 'o@example.com', role: 'owner' }], teamEvents: prefs.TEAM_EVENTS,
  payResult: null, importedOrders: [{ ref: 'S-1', customer_name: 'Pat', customer_email: '', status: 'paid', total_cents: 5000, placed_on: '2025-10-05', note: '' }], importedTxns: [],
};
test('every new Payments part renders from plain data, escapes what a customer typed, and shows its controls', () => {
  assert.match(render('gateway-banner', X), /Integrate Payment Gateway/);
  assert.equal(render('gateway-banner', { ...X, gateway: { ready: true } }).trim(), '');
  const ab = render('tab-abandoned', X);
  assert.match(ab, /ORD-0001/); assert.match(ab, /still unpaid/); assert.ok(!ab.includes('<script>'), 'a customer name is escaped'); assert.match(ab, /Check now/);
  assert.match(render('tab-abandoned', { ...X, abandoned: [] }), /No abandoned checkouts yet/);
  const settings = render('settings-extra', X);
  for (const text of ['Receipts and tax wording', 'Customer notifications', 'Team notifications', 'Automatic tax is not offered', 'Gift card sent', 'name="tax_display"', 'name="receipts_enabled"', 'name="events"', 'name="user_ids"']) assert.ok(settings.includes(text), text);
  assert.ok(!render('settings-extra', { ...X, canManage: false }).includes('name="tax_display"'), 'no form for someone who cannot change it');
  assert.match(render('store-tax-zones', X), /Canada/); assert.match(render('store-tax-zones', X), /name="regions"/);
  assert.ok(!render('store-tax-zones', { ...X, canManage: false }).includes('name="regions"'));
  assert.match(render('imported-orders', X), /S-1/); assert.match(render('imported-orders', X), /Imported/); assert.equal(render('imported-txns', X).trim(), '');
  const panel = render('import-panel', X, { kind: 'orders', tab: 'orders' });
  assert.match(panel, /Import orders as CSV/); assert.match(panel, /name="apply"/); assert.match(panel, /reference, total/);
  const summary = render('import-panel', { ...X, payResult: { import: true, kind: 'orders', applied: false, created: 1, skipped: 0, problems: [{ line: 3, error: 'No total' }], total_cents: 5000, rows: [{ line: 2, state: 'new', label: 'S-9', cents: 5000 }, { line: 3, state: 'error', label: 'No total' }] } }, { kind: 'orders', tab: 'orders' });
  assert.match(summary, /Preview, nothing saved yet/); assert.match(summary, /would add/); assert.match(summary, /No total/);
  assert.doesNotMatch(render('import-panel', { ...X, canEdit: false }, { kind: 'products', tab: 'products' }), /<textarea/);
  const bar = render('filter-bar', X, { tab: 'invoices', active: true, fields: [{ type: 'search', name: 'q', label: 'Search', value: 'a"b' }, { type: 'select', name: 'status', label: 'Status', value: 'draft', options: ['draft', ['issued', 'Sent']] }] });
  assert.match(bar, /Clear filters/); assert.match(bar, /value="a&#34;b"/); assert.match(bar, /<option value="draft" selected>/); assert.match(bar, />Sent</);
});
test('every Payments template still compiles', () => {
  for (const f of ['crm-payments', 'crm-payments-w2', 'crm-payments-lane6', 'crm-payments-lane1']) {
    assert.doesNotThrow(() => ejs.compile(fs.readFileSync(`views/tools/${f}.ejs`, 'utf8'), { filename: `views/tools/${f}.ejs` }), f);
  }
  assert.doesNotThrow(() => ejs.compile(fs.readFileSync('views/public/pay.ejs', 'utf8'), { filename: 'views/public/pay.ejs' }));
});
