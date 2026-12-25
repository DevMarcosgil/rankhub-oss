// test/ghl-audit-cells.pure.test.js - no database, no network. The audit cells must match the source, so a stale cell cannot recur.
//
// Three rules, checked for every Payments route in docs/re/gohighlevel/walk-2026-10-30/route-map.tsv (GHL parity build plan, Lane 1):
//   1. Each route has a proof below: one or more patterns that must be found in named source files when the feature exists.
//   2. A route marked tab/page has ALL its proofs in the source. A route marked partial or missing has at least one proof absent,
//      so the day the feature lands the test fails and says "update the cell" (the 2026-10-30 walk found several 'partial' cells that
//      were already built).
//   3. docs/GAP-AUDIT.md, section "2026-10-30 - GoHighLevel", says the same as route-map.tsv: done where the map says tab/page,
//      the map's own word (missing, partial) otherwise, and the same target page. The target tab must be a real tab of the Payments page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (f) => fs.readFileSync(f, 'utf8');
const MAP = 'docs/re/gohighlevel/walk-2026-10-30/route-map.tsv';
const rows = read(MAP).split(/\r?\n/).filter(Boolean).slice(1).map((l) => { const [ghl_route, ours, status, note] = l.split('\t'); return { ghl_route, ours, status, note }; });
const payments = rows.filter((r) => r.ghl_route.startsWith('/payments/'));

const TOOL = 'src/tools/crm-payments.js'; const ONLINE = 'src/tools/crm-payments-online.js'; const W2 = 'views/tools/crm-payments-w2.ejs'; const L1 = 'views/tools/crm-payments-lane1.ejs'; const L6 = 'views/tools/crm-payments-lane6.ejs'; const VIEW = 'views/tools/crm-payments.ejs';
const PROOF = {
  '/payments/coupons': [[TOOL, /'save-coupon'/], [TOOL, /\['coupons', 'Coupons'\]/]],
  '/payments/gift-cards': [[TOOL, /'issue-gift-card'/], [TOOL, /\['giftcards', 'Gift cards'\]/]],
  '/payments/integrations': [[ONLINE, /'save-pay-account'/], [W2, /Stripe secret key/], [W2, /Webhook signing secret/]],
  '/payments/integrations/dashboard': [[ONLINE, /'save-pay-account'/], [W2, /Stripe secret key/]],
  '/payments/invoice-templates': [[TOOL, /'save-template'/], [TOOL, /\['templates', 'Templates'\]/]],
  '/payments/invoices': [[TOOL, /\['invoices', 'Invoices'\]/], [TOOL, /'create-document'/]],
  '/payments/products': [[TOOL, /'save-product'/], [TOOL, /\['products', 'Products'\]/]],
  '/payments/products/collections': [[ONLINE, /'save-collection'/]],
  '/payments/products/inventory': [[ONLINE, /'adjust-stock'/]],
  '/payments/products/reviews': [[ONLINE, /'moderate-review'/]],
  '/payments/proposals-estimates': [[TOOL, /\['estimates', 'Estimates'\]/]],
  '/payments/proposals-estimates/templates': [[TOOL, /\['templates', 'Templates'\]/]],
  '/payments/recurring-templates': [[TOOL, /'create-schedule'/], [TOOL, /\['recurring', 'Recurring'\]/]],
  '/payments/settings/notifications': [[ONLINE, /'save-notify-template'/], [L1, /Customer notifications/]],
  '/payments/settings/payment-links': [[ONLINE, /'save-link'/]],
  '/payments/settings/pickup-in-store': [[W2, /name="pickup_enabled"/], [W2, /Pickup instructions/]],
  '/payments/settings/receipts': [[ONLINE, /'save-pay-prefs'/], [L1, /name="receipts_enabled"/]],
  '/payments/settings/shipping': [[ONLINE, /'save-zone'/], [W2, /Ship orders/]],
  '/payments/settings/shipping-origin': [[W2, /name="origin_address"/], [W2, /Ships from/]],
  '/payments/settings/subscriptions': [[ONLINE, /'create-subscription'/], [ONLINE, /\['subscriptions', 'Subscriptions'\]/]],
  '/payments/settings/taxes/automatic': [['src/crm/processor/stripe.js', /automatic_tax/], [L1, /name="auto_tax"/]],
  '/payments/settings/taxes/display': [['src/crm/pay-prefs.js', /tax_display/], [L1, /name="tax_display"/]],
  '/payments/settings/taxes/manual-rates': [[TOOL, /'save-tax-rate'/]],
  '/payments/settings/taxes/manual-zones': [[ONLINE, /'save-tax-zone'/], [L1, /name="regions"/]],
  '/payments/settings/team-notifications': [[ONLINE, /'save-team-notify'/], [L1, /Team notifications/]],
  '/payments/settings/{id}': [[TOOL, /\['settings', 'Settings'\]/]],
  '/payments/v2/abandoned-checkouts': [[ONLINE, /\['abandoned', 'Abandoned checkouts'\]/], [L1, /part === 'tab-abandoned'/]],
  '/payments/v2/estimates': [[TOOL, /\['estimates', 'Estimates'\]/]],
  '/payments/v2/orders': [[ONLINE, /'fulfill-order'/], [ONLINE, /\['orders', 'Orders'\]/]],
  '/payments/v2/paymentlinks': [[ONLINE, /'save-link'/], [ONLINE, /\['links', 'Payment links'\]/]],
  '/payments/v2/subscriptions': [[ONLINE, /'create-subscription'/]],
  '/payments/v2/transactions': [[TOOL, /\['transactions', 'Transactions'\]/]],
};
const found = (route) => PROOF[route].map(([file, re]) => ({ file, re, ok: re.test(read(file)) }));

test('every Payments route in the route map has a proof, and no proof is left over', () => {
  assert.ok(payments.length >= 30, `the route map lists ${payments.length} payments routes`);
  assert.deepEqual(payments.map((r) => r.ghl_route).filter((r) => !PROOF[r]), [], 'add a proof for each new payments route');
  assert.deepEqual(Object.keys(PROOF).filter((k) => !payments.some((r) => r.ghl_route === k)), [], 'remove proofs for routes that left the map');
});
test('the route map status matches the source: built means every proof is found, partial or missing means one is not', () => {
  for (const r of payments) {
    const proofs = found(r.ghl_route);
    const built = proofs.every((p) => p.ok);
    const missing = proofs.filter((p) => !p.ok).map((p) => `${p.file} ${p.re}`);
    if (['tab', 'page'].includes(r.status)) assert.ok(built, `${r.ghl_route} is marked ${r.status} but the source lacks: ${missing.join('; ')}`);
    else { assert.ok(['partial', 'missing'].includes(r.status), `${r.ghl_route}: unknown status ${r.status}`); assert.ok(!built, `${r.ghl_route} is marked ${r.status} but the source already has all of it: update the route map and docs/GAP-AUDIT.md`); }
  }
});
test('a built route points at a real tab of the Payments page', () => {
  const tabs = new Set([...read(TOOL).matchAll(/\['([a-z]+)', '[^']+'\]/g)].map((m) => m[1]).concat([...read(ONLINE).matchAll(/\['([a-z]+)', '[^']+'\]/g)].map((m) => m[1])));
  for (const k of ['invoices', 'abandoned', 'settings', 'store', 'online', 'orders']) assert.ok(tabs.has(k), k);
  for (const r of payments.filter((x) => ['tab', 'page'].includes(x.status))) {
    const m = /^\/crm\/payments\?tab=([a-z]+)$/.exec(r.ours);
    assert.ok(m, `${r.ghl_route}: "${r.ours}" is not a Payments tab address`);
    assert.ok(tabs.has(m[1]), `${r.ghl_route}: tab "${m[1]}" does not exist on the Payments page`);
  }
  for (const r of payments.filter((x) => x.status === 'missing')) assert.equal(r.ours, '-', `${r.ghl_route}: a missing route has no target`);
});

// docs/GAP-AUDIT.md, the GoHighLevel section: | GHL-NN | `route` → `ours` or — | note | status | ...
const audit = read('docs/GAP-AUDIT.md');
const section = audit.slice(audit.indexOf('## 2026-10-30 — GoHighLevel'));
const auditRows = [...section.matchAll(/^\| (GHL-\d+) \| `([^`]+)` → (`([^`]+)`|—) \| (.*?) \| (missing tab|missing|partial|done) \| /gm)].map((m) => ({ id: m[1], route: m[2], ours: m[4] || '-', note: m[5], status: m[6] }));
test('the audit section parses, and every row for a route says what the route map says', () => {
  assert.ok(auditRows.length >= 60, `${auditRows.length} GHL rows parsed`);
  const byRoute = new Map(rows.map((r) => [r.ghl_route, r]));
  let checked = 0;
  for (const a of auditRows.filter((x) => x.status !== 'missing tab')) {
    const r = byRoute.get(a.route);
    assert.ok(r, `${a.id}: route ${a.route} is not in the route map`);
    const want = ['tab', 'page'].includes(r.status) ? 'done' : r.status;
    assert.equal(a.status, want, `${a.id} ${a.route}: audit says ${a.status}, route map says ${r.status}`);
    assert.equal(a.ours, r.ours, `${a.id} ${a.route}: audit target ${a.ours}, route map target ${r.ours}`);
    checked++;
  }
  assert.ok(checked >= 30, `${checked} route rows compared`);
});
test('every Payments row the walk listed is in the audit and the ones that were built are marked done', () => {
  const pay = auditRows.filter((a) => a.route.startsWith('/payments/'));
  const ids = Object.fromEntries(pay.map((a) => [a.route, a]));
  for (const route of ['/payments/settings/team-notifications', '/payments/integrations', '/payments/integrations/dashboard', '/payments/settings/notifications', '/payments/settings/receipts', '/payments/settings/taxes/display', '/payments/settings/taxes/manual-zones', '/payments/v2/abandoned-checkouts']) {
    assert.equal(ids[route]?.status, 'done', route);
  }
  assert.equal(ids['/payments/settings/taxes/automatic']?.status, 'missing', 'left open on purpose, with the reason in the cell');
  assert.match(ids['/payments/settings/taxes/automatic'].note, /charge tax twice/);
});
test('the Settings tab and the audit say the same thing about automatic tax', () => {
  assert.match(read(L1), /Automatic tax is not offered/);
  assert.doesNotMatch(read(VIEW), /needs Marcos's decision/);
  assert.doesNotMatch(read('docs/GAP-AUDIT.md'), /no payment processor is connected/);
  assert.ok(read(L6).length > 0);
});
