// Orders (GHL parity wave 2, lane 17; migration 313): the checkout behind payment links, order forms and the store, plus the
// store's shipping, pickup, tax and fee settings. An order is priced by src/crm/order-math.js, becomes an ISSUED INVOICE (so
// the sale reaches Books through the invoice functions that already post there), and is paid through the processor layer
// (src/crm/online-pay.js). Nothing here charges anyone: no hosted payment page is made unless online payments are on.
//
// The lanes that sell things call placeOrder():
//   lane 11 (store checkout):  placeOrder(scope, { items: [{ product_id, price_id?, quantity }], customer, delivery, ship, coupon_code,
//                              request_key }, { channel: 'store', successUrl, cancelUrl })
//   lane 15 (rebilling):       src/crm/pay-subscriptions.js createSubscription, and online-pay.js chargeSavedCard / startInvoicePayment.
// Prices are always read on the server (a product's or catalog price's amount); a browser never names an amount.
import { q, one } from '../db.js';
import { tx, txRetry, fail, str, idOf, activity, createContact } from './store.js';
import { classifyEmail, isPlaceholderReason, recordPlaceholderIfNeeded } from './placeholder-email.js';
import { emitEvent } from './events.js';
import { centsOf, money, createDocument, addLine, finalize, voidDocument, readDocument, recordPayment } from './payments.js';
import { applyCoupon } from './catalog.js';
import { couponProblem } from './pay-math.js';
import { businessDay } from '../field/store.js';
import { priceOrder, parseStates, stateCode, countryCode, rateFor, dollarsText, quantityText, OrderRuleError, DELIVERY } from './order-math.js';
import { startInvoicePayment, resolveStatus } from './online-pay.js';
import { queueMoneyMessage } from './pay-messages.js';
import { assertStock, afterOrderPaid, recordGiftSales, cleanGift } from './pay-store.js';
import { ensureSweepJob } from './pay-sweeps.js';
import { customerMessage, taxLine, teamAlert, getPrefs } from './pay-prefs.js';
import { previewGift, applyGiftToInvoice, reverseGiftPayments } from './pay-gift-w62.js'; // W6.2 D-A6-039: a gift card code at checkout
import { config } from '../config.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const flag = (v) => (['1', 'true', 'on', 'yes', true, 1].includes(v) ? 1 : 0);
export const ORDER_STATUSES = ['pending', 'paid', 'canceled', 'refunded'];
export const MAX_ITEMS = 40;

// ---------------------------------------------------------------------------------------------- store settings
const STORE_DEFAULTS = { shipping_enabled: 0, pickup_enabled: 0, tax_on_shipping: 0, origin_name: '', origin_address: '', origin_state: '', pickup_instructions: '' };
export async function loadStore(scope) {
  const W = scope.workspaceId; const P = scope.projectId;
  const store = (await one('SELECT * FROM crm_store_settings WHERE workspace_id=? AND project_id=?', [W, P])) || STORE_DEFAULTS;
  const zones = await q('SELECT * FROM crm_ship_zones WHERE workspace_id=? AND project_id=? ORDER BY position, id', [W, P]);
  const regions = await q('SELECT * FROM crm_tax_regions WHERE workspace_id=? AND project_id=? ORDER BY state', [W, P]);
  const fees = await q('SELECT * FROM crm_pay_fees WHERE workspace_id=? AND project_id=? ORDER BY id', [W, P]);
  const taxZones = await q('SELECT * FROM crm_tax_zones WHERE workspace_id=? AND project_id=? ORDER BY position, id', [W, P]);
  const set = await one('SELECT tax_rate_bp, auto_tax FROM crm_payment_settings WHERE project_id=? AND workspace_id=?', [P, W]);
  // W6.3 GHL-09: the rate table is read only while Automatic tax is on.
  const locations = Number(set?.auto_tax) === 1 ? await q('SELECT id, country, state, county, city, zip, rate_bp, active FROM crm_tax_locations WHERE workspace_id=? AND project_id=? AND active=1', [W, P]) : null;
  return { store, zones, regions, taxZones, fees, defaultRateBp: Number(set?.tax_rate_bp || 0), locations };
}
export async function saveStoreSettings(scope, input) {
  const state = input.origin_state ? (stateCode(input.origin_state) || fail(400, 'Origin state must be a two-letter state code')) : '';
  await q(`INSERT INTO crm_store_settings (project_id, workspace_id, shipping_enabled, pickup_enabled, tax_on_shipping, origin_name, origin_address, origin_state, pickup_instructions) VALUES (?,?,?,?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE shipping_enabled=VALUES(shipping_enabled), pickup_enabled=VALUES(pickup_enabled), tax_on_shipping=VALUES(tax_on_shipping), origin_name=VALUES(origin_name), origin_address=VALUES(origin_address), origin_state=VALUES(origin_state), pickup_instructions=VALUES(pickup_instructions), updated_at=CURRENT_TIMESTAMP(3)`,
  [scope.projectId, scope.workspaceId, flag(input.shipping_enabled), flag(input.pickup_enabled), flag(input.tax_on_shipping), str(input.origin_name, { max: 120, label: 'Name' }), str(input.origin_address, { max: 300, label: 'Address' }), state, str(input.pickup_instructions, { max: 500, label: 'Pickup instructions' })]);
  return { saved: true };
}
export async function saveZone(scope, input) {
  const name = str(input.name, { max: 80, min: 1, label: 'Zone name' });
  const country = countryCode(input.country) || fail(400, 'Choose a two-letter country code');
  let states; try { states = parseStates(input.states, country); } catch (e) { if (e instanceof OrderRuleError) fail(400, e.message); throw e; }
  const flat = centsOf(input.flat_rate, 'Flat rate');
  const free = input.free_over !== undefined && input.free_over !== '' ? centsOf(input.free_over, 'Free over') : null;
  const args = [name, states.join(','), flat.toString(), free == null ? null : free.toString(), flag(input.active ?? 1), Number(input.position) || 0, country];
  if (input.zone_id) {
    const r = await q('UPDATE crm_ship_zones SET name=?, states=?, flat_rate_cents=?, free_over_cents=?, active=?, position=?, country=? WHERE id=? AND workspace_id=? AND project_id=?', [...args, idOf(input.zone_id, 'Zone'), scope.workspaceId, scope.projectId]);
    if (!r.affectedRows) fail(404, 'Zone not found');
    return { id: Number(input.zone_id) };
  }
  const n = await one('SELECT COUNT(*) AS n FROM crm_ship_zones WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  if (Number(n.n) >= 50) fail(400, 'Use up to 50 shipping zones');
  const r = await q('INSERT INTO crm_ship_zones (workspace_id, project_id, name, states, flat_rate_cents, free_over_cents, active, position, country) VALUES (?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, ...args]);
  return { id: Number(r.insertId) };
}
export async function removeZone(scope, input) {
  const r = await q('DELETE FROM crm_ship_zones WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.zone_id, 'Zone'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Zone not found');
  return { removed: true };
}
export async function saveTaxRegion(scope, input) {
  const state = stateCode(input.state) || fail(400, 'Choose a two-letter state code');
  const s = String(input.rate ?? '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s) || Number(s) > 30) fail(400, 'Tax rate is a percent like 6 or 7.25 (up to 30)');
  const bp = Math.round(Number(s) * 100);
  await q('INSERT INTO crm_tax_regions (workspace_id, project_id, state, label, rate_bp, active) VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE label=VALUES(label), rate_bp=VALUES(rate_bp), active=VALUES(active)',
    [scope.workspaceId, scope.projectId, state, str(input.label, { max: 80, label: 'Label' }), bp, flag(input.active ?? 1)]);
  return { state, rate_bp: bp };
}
export async function removeTaxRegion(scope, input) {
  const r = await q('DELETE FROM crm_tax_regions WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.region_id, 'Region'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Region not found');
  return { removed: true };
}
// Tax zones (Lane 1, migration 330): one rate for a group of regions in a country (a multi-state group, or a whole country with *).
// A per-state rate above still wins for that US state; otherwise the first active zone (lowest position) that covers the ship-to place.
export async function saveTaxZone(scope, input) {
  const name = str(input.name, { max: 80, min: 1, label: 'Zone name' });
  const country = countryCode(input.country) || fail(400, 'Choose a two-letter country code');
  let regions; try { regions = parseStates(input.regions, country); } catch (e) { if (e instanceof OrderRuleError) fail(400, e.message); throw e; }
  const s = String(input.rate ?? '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s) || Number(s) > 30) fail(400, 'Tax rate is a percent like 6 or 7.25 (up to 30)');
  const bp = Math.round(Number(s) * 100);
  const args = [name, country, regions.join(','), bp, flag(input.active ?? 1), Number(input.position) || 0];
  if (input.zone_id) {
    const r = await q('UPDATE crm_tax_zones SET name=?, country=?, regions=?, rate_bp=?, active=?, position=? WHERE id=? AND workspace_id=? AND project_id=?', [...args, idOf(input.zone_id, 'Tax zone'), scope.workspaceId, scope.projectId]);
    if (!r.affectedRows) fail(404, 'Tax zone not found');
    return { id: Number(input.zone_id), rate_bp: bp };
  }
  const n = await one('SELECT COUNT(*) AS n FROM crm_tax_zones WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  if (Number(n.n) >= 50) fail(400, 'Use up to 50 tax zones');
  const r = await q('INSERT INTO crm_tax_zones (workspace_id, project_id, name, country, regions, rate_bp, active, position) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, ...args]);
  return { id: Number(r.insertId), rate_bp: bp };
}
export async function removeTaxZone(scope, input) {
  const r = await q('DELETE FROM crm_tax_zones WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.zone_id, 'Tax zone'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Tax zone not found');
  return { removed: true };
}
export async function saveFee(scope, input) {
  const kind = ['fixed', 'percent'].includes(input.kind) ? input.kind : fail(400, 'Choose fixed or percent');
  const name = str(input.name, { max: 80, min: 1, label: 'Fee name' });
  let cents = 0n; let bp = 0;
  if (kind === 'fixed') { cents = centsOf(input.amount, 'Amount'); if (cents <= 0n) fail(400, 'Amount must be more than zero'); }
  else { const s = String(input.percent ?? '').trim(); if (!/^\d+(\.\d{1,2})?$/.test(s) || Number(s) <= 0 || Number(s) > 50) fail(400, 'Percent is above 0 and at most 50'); bp = Math.round(Number(s) * 100); }
  const args = [name, kind, cents.toString(), bp, flag(input.taxable), flag(input.active ?? 1)];
  if (input.fee_id) {
    const r = await q('UPDATE crm_pay_fees SET name=?, kind=?, fee_cents=?, percent_bp=?, taxable=?, active=? WHERE id=? AND workspace_id=? AND project_id=?', [...args, idOf(input.fee_id, 'Fee'), scope.workspaceId, scope.projectId]);
    if (!r.affectedRows) fail(404, 'Fee not found');
    return { id: Number(input.fee_id) };
  }
  const n = await one('SELECT COUNT(*) AS n FROM crm_pay_fees WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  if (Number(n.n) >= 20) fail(400, 'Use up to 20 fees');
  const r = await q('INSERT INTO crm_pay_fees (workspace_id, project_id, name, kind, fee_cents, percent_bp, taxable, active) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, ...args]);
  return { id: Number(r.insertId) };
}
export async function removeFee(scope, input) {
  const r = await q('DELETE FROM crm_pay_fees WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.fee_id, 'Fee'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Fee not found');
  return { removed: true };
}
const OPTION_DEFAULTS = { sub_retry_days: '3,5,7', sub_after_final: 'cancel', link_expiry_days: null, link_collect_phone: 0, link_allow_coupon: 1, allow_pay_later: 0, link_success_message: '', late_fee_kind: 'off', late_fee_cents: 0, late_fee_bp: 0, late_fee_grace_days: 7, late_fee_repeat_days: 0, late_fee_max: 1 };
export async function getOptions(scope) {
  return (await one('SELECT * FROM crm_pay_options WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])) || OPTION_DEFAULTS;
}
// Late fees (migration 315): after the grace days past an invoice's due date a fee INVOICE is made (src/crm/pay-sweeps.js); repeated every N days up to a maximum.
export async function saveLateFees(scope, input) {
  const kind = ['off', 'fixed', 'percent'].includes(input.late_fee_kind) ? input.late_fee_kind : fail(400, 'Choose off, fixed or percent');
  let cents = 0n; let bp = 0;
  if (kind === 'fixed') { cents = centsOf(input.late_fee, 'Late fee'); if (cents <= 0n) fail(400, 'The late fee must be more than zero'); }
  if (kind === 'percent') { const s = String(input.late_fee_percent ?? '').trim(); if (!/^\d+(\.\d{1,2})?$/.test(s) || Number(s) <= 0 || Number(s) > 50) fail(400, 'Percent is above 0 and at most 50'); bp = Math.round(Number(s) * 100); }
  const num = (v, d, lo, hi, label) => { const n = v === undefined || v === '' ? d : Number(v); if (!Number.isInteger(n) || n < lo || n > hi) fail(400, `${label} is a whole number from ${lo} to ${hi}`); return n; };
  const grace = num(input.late_fee_grace_days, 7, 0, 90, 'Grace days'); const repeat = num(input.late_fee_repeat_days, 0, 0, 90, 'Repeat days'); const max = num(input.late_fee_max, 1, 1, 12, 'Number of fees');
  await q(`INSERT INTO crm_pay_options (project_id, workspace_id, late_fee_kind, late_fee_cents, late_fee_bp, late_fee_grace_days, late_fee_repeat_days, late_fee_max) VALUES (?,?,?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE late_fee_kind=VALUES(late_fee_kind), late_fee_cents=VALUES(late_fee_cents), late_fee_bp=VALUES(late_fee_bp), late_fee_grace_days=VALUES(late_fee_grace_days), late_fee_repeat_days=VALUES(late_fee_repeat_days), late_fee_max=VALUES(late_fee_max), updated_at=CURRENT_TIMESTAMP(3)`,
  [scope.projectId, scope.workspaceId, kind, cents.toString(), bp, grace, repeat, max]);
  if (kind !== 'off') await ensureSweepJob();
  return { saved: true };
}
// Subscription retry rules (days after a failed renewal to wait before each retry, then what to do when the last one fails) and
// the defaults a new payment link starts with.
export async function saveOptions(scope, input) {
  const days = String(input.sub_retry_days ?? OPTION_DEFAULTS.sub_retry_days).split(/[\s,]+/).filter(Boolean);
  if (days.length > 6 || days.some((d) => !/^\d{1,2}$/.test(d) || Number(d) < 1 || Number(d) > 30)) fail(400, 'Retry days are up to 6 whole numbers from 1 to 30, like 3,5,7');
  const after = ['cancel', 'pause', 'leave'].includes(input.sub_after_final) ? input.sub_after_final : fail(400, 'Choose cancel, pause or leave for after the last retry');
  let expiry = null;
  if (input.link_expiry_days !== undefined && input.link_expiry_days !== '') { expiry = Number(input.link_expiry_days); if (!Number.isInteger(expiry) || expiry < 1 || expiry > 365) fail(400, 'Link expiry is 1 to 365 days'); }
  await q(`INSERT INTO crm_pay_options (project_id, workspace_id, sub_retry_days, sub_after_final, link_expiry_days, link_collect_phone, link_allow_coupon, allow_pay_later, link_success_message) VALUES (?,?,?,?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE sub_retry_days=VALUES(sub_retry_days), sub_after_final=VALUES(sub_after_final), link_expiry_days=VALUES(link_expiry_days), link_collect_phone=VALUES(link_collect_phone), link_allow_coupon=VALUES(link_allow_coupon), allow_pay_later=VALUES(allow_pay_later), link_success_message=VALUES(link_success_message), updated_at=CURRENT_TIMESTAMP(3)`,
  [scope.projectId, scope.workspaceId, days.join(','), after, expiry, flag(input.link_collect_phone), flag(input.link_allow_coupon ?? 1), flag(input.allow_pay_later), str(input.link_success_message, { max: 300, label: 'Thank-you message' })]);
  return { saved: true };
}

// ---------------------------------------------------------------------------------------------- pricing an order
const parseIds = (v) => { try { const x = v ? JSON.parse(v) : null; return Array.isArray(x) && x.length ? x.map(Number) : null; } catch { return null; } };
// A coupon the customer typed: valid today, under its limits (read-only; applying it to the invoice re-checks under lock).
export async function couponForPricing(scope, code, contactId = null) {
  const c = await one('SELECT * FROM crm_coupons WHERE workspace_id=? AND project_id=? AND code=?', [scope.workspaceId, scope.projectId, String(code || '').trim().toUpperCase().replace(/\s+/g, '')]);
  if (!c) fail(404, 'No coupon has that code');
  const used = await one('SELECT COUNT(*) AS n FROM crm_coupon_redemptions WHERE workspace_id=? AND project_id=? AND coupon_id=? AND released_at IS NULL', [scope.workspaceId, scope.projectId, c.id]);
  const mine = contactId ? await one('SELECT COUNT(*) AS n FROM crm_coupon_redemptions WHERE workspace_id=? AND project_id=? AND coupon_id=? AND contact_id=? AND released_at IS NULL', [scope.workspaceId, scope.projectId, c.id, contactId]) : { n: 0 };
  const why = couponProblem(c, { today: businessDay().date, redeemed: Number(used.n), redeemedByContact: Number(mine.n) });
  if (why) fail(409, why);
  return { id: c.id, code: c.code, kind: c.kind, percent_bp: c.percent_bp, amount_cents: c.amount_cents, product_ids: parseIds(c.product_ids), price_ids: parseIds(c.price_ids) };
}
// Items the server prices itself: { product_id, price_id?, quantity } from a store, priced from the catalog; or the payment link's own
// lines (description, unit_price_cents, quantity_milli, taxable, product_id, price_id) read from the database by pay-links.js.
// Request input is NEVER trusted for a price: raw items are { product_id, price_id?, quantity } and are always priced from the catalog here.
// Payment-link lines are loaded from the database by the caller and passed in `trustedLines`, a separate parameter no request can set.
export async function resolveItems(scope, raw, { trustedLines = null } = {}) {
  const list = trustedLines ? trustedLines.map((l) => ({ ...l, trusted: true })) : (Array.isArray(raw) ? raw : []).map((r) => ({ product_id: r?.product_id, price_id: r?.price_id, quantity: r?.quantity }));
  if (!list.length) fail(400, 'The order has nothing in it');
  if (list.length > MAX_ITEMS) fail(400, `Use up to ${MAX_ITEMS} items`);
  const out = [];
  for (const it of list) {
    if (it.trusted) { out.push({ description: String(it.description).slice(0, 500), quantity_milli: BigInt(it.quantity_milli), unit_price_cents: BigInt(it.unit_price_cents), taxable: Number(it.taxable) ? 1 : 0, product_id: it.product_id ?? null, price_id: it.price_id ?? null }); continue; }
    const p = await one('SELECT * FROM crm_products WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(it.product_id, 'Product'), scope.workspaceId, scope.projectId]);
    if (!p) fail(404, 'A product in the order was not found');
    let price = BigInt(p.price_cents); let label = p.name; let priceId = null;
    if (it.price_id) {
      const cp = await one('SELECT * FROM crm_prices WHERE id=? AND workspace_id=? AND project_id=? AND product_id=? AND archived_at IS NULL', [idOf(it.price_id, 'Price'), scope.workspaceId, scope.projectId, p.id]);
      if (!cp) fail(404, 'A price in the order was not found');
      if (cp.kind === 'recurring') fail(400, 'A subscription price is sold with a subscription link, not in an order');
      price = BigInt(cp.amount_cents); priceId = cp.id; if (cp.label) label = `${p.name} - ${cp.label}`;
    }
    const qty = Number(it.quantity ?? 1);
    if (!Number.isInteger(qty) || qty < 1 || qty > 999) fail(400, 'Quantity is a whole number from 1 to 999');
    if (p.kind === 'gift_card' && qty !== 1) fail(400, 'Gift cards are bought one at a time');
    // W6.3 D-A6-003: a product in an exempt tax category is not taxed in the store either. (A category with its own rate applies to estimates and invoices; an order has one rate.)
    const exempt = p.tax_category_id ? await one("SELECT id FROM crm_tax_categories WHERE id=? AND workspace_id=? AND project_id=? AND kind='exempt' AND archived_at IS NULL", [p.tax_category_id, scope.workspaceId, scope.projectId]) : null;
    out.push({ description: label.slice(0, 500), quantity_milli: BigInt(qty) * 1000n, unit_price_cents: price, taxable: Number(p.taxable) && !exempt ? 1 : 0, product_id: p.id, price_id: priceId });
  }
  await assertStock(scope, out);
  return out;
}
export function priceFor(ctx, { items, delivery, state, country = 'US', coupon, city = '', zip = '' }) {
  try { return priceOrder({ items, delivery, state, country, store: ctx.store, zones: ctx.zones, regions: ctx.regions, taxZones: ctx.taxZones, fees: ctx.fees, coupon, defaultRateBp: ctx.defaultRateBp, locations: ctx.locations, city, zip }); }
  catch (e) { if (e instanceof OrderRuleError) fail(400, e.message); throw e; }
}
// What the page shows before paying: the same math the invoice will use.
export async function quote(scope, input, { trustedLines = null } = {}) {
  const ctx = await loadStore(scope);
  const items = await resolveItems(scope, input.items, { trustedLines });
  const coupon = input.coupon_code ? await couponForPricing(scope, input.coupon_code) : null;
  const p = priceFor(ctx, { items, delivery: input.delivery || 'none', state: input.ship?.state || input.state || '', country: countryCode(input.ship?.country) || 'US', coupon, city: input.ship?.city || '', zip: input.ship?.zip || '' });
  const gift = input.gift_code ? await previewGift(scope, input.gift_code, p.total) : null; // W6.2: only the amount it would pay is shown, never the code or the balance
  return { lines: p.lines.map((l) => ({ kind: l.kind, description: l.description, quantity_milli: Number(l.quantity_milli), unit_price_cents: Number(l.unit_price_cents), line_total_cents: Number(l.line_total_cents) })), subtotal_cents: Number(p.subtotal), discount_cents: Number(p.discount), shipping_cents: Number(p.shipping), fees_cents: Number(p.fees), tax_cents: Number(p.tax), total_cents: Number(p.total), rate_bp: p.rate_bp, zone: p.zone, ...(gift ? { gift_cents: gift.gift_cents, due_cents: gift.due_cents } : {}) };
}

// ---------------------------------------------------------------------------------------------- placing an order
async function nextOrderNumber(db, scope) {
  await db.run("INSERT IGNORE INTO crm_doc_counters (project_id, kind, next_number) VALUES (?,'order',1)", [scope.projectId]);
  const row = await db.get("SELECT next_number FROM crm_doc_counters WHERE project_id=? AND kind='order' FOR UPDATE", [scope.projectId]);
  await db.run("UPDATE crm_doc_counters SET next_number=next_number+1 WHERE project_id=? AND kind='order'", [scope.projectId]);
  return `ORD-${String(row.next_number).padStart(4, '0')}`;
}
export function cleanCustomer(c = {}) {
  const name = str(c.name, { max: 160, min: 1, label: 'Name' });
  const classified = classifyEmail(c.email);
  if (!classified.email && !isPlaceholderReason(classified.reason)) fail(400, 'Enter your email address');
  const email = classified.email; // null when the address is a placeholder
  const phone = str(c.phone, { max: 40, label: 'Phone' });
  return { name, email, phone, emailClassified: classified, emailRaw: c.email };
}
export function cleanShip(s = {}, delivery) {
  if (delivery !== 'ship') return { name: '', line1: '', line2: '', city: '', state: '', zip: '', country: 'US' };
  const country = countryCode(s.country) || fail(400, 'Choose a two-letter country code');
  const state = country === 'US' ? (stateCode(s.state) || fail(400, 'Choose the state to ship to')) : str(s.state, { max: 10, label: 'Region' }).toUpperCase();
  const zip = str(s.zip, { max: 12, min: 3, label: 'ZIP' });
  if (!/^[0-9A-Za-z -]{3,12}$/.test(zip)) fail(400, 'Enter a valid ZIP code');
  return { name: str(s.name, { max: 120, min: 1, label: 'Ship-to name' }), line1: str(s.line1, { max: 200, min: 1, label: 'Address' }), line2: str(s.line2, { max: 200, label: 'Address line 2' }), city: str(s.city, { max: 100, min: 1, label: 'City' }), state, zip, country };
}
// Creates the order (once per request key), its invoice, and the hosted payment. Safe to call again with the same request key:
// it resumes where it stopped and returns the same hosted page.
export async function placeOrder(scope, input, { channel = 'order_form', source = 'link', linkId = null, successUrl, cancelUrl, trustedLines = null } = {}) {
  const requestKey = String(input.request_key || '');
  if (!UUID.test(requestKey)) fail(400, 'Missing order key');
  // W6.2 D-A6-018: "pay later" makes an unpaid order the team collects themselves. Only when the workspace turned it on, and never with a gift card.
  const later = ['1', 'true', 'on', true, 1].includes(input.pay_later);
  if (later) {
    if (!Number((await getOptions(scope)).allow_pay_later)) fail(400, 'Pay later is not offered here');
    if (input.gift_code) fail(400, 'A gift card is used when you pay online. Remove it to pay later.');
  } else {
    const st = await resolveStatus(scope, { channel });
    if (!st.ready) fail(409, st.reason);
  }
  const delivery = DELIVERY.includes(input.delivery) ? input.delivery : 'none';
  const customer = cleanCustomer(input.customer);
  const ship = cleanShip(input.ship, delivery);
  const notes = str(input.notes, { max: 1000, label: 'Notes' });
  const gift = cleanGift(input.gift);
  const ctx = await loadStore(scope);
  const items = await resolveItems(scope, input.items, { trustedLines });
  let coupon = null;
  if (input.coupon_code) {
    // A gift card is issued at its full price, so a discounted purchase would mint more value than was paid for.
    const ids = items.map((i) => i.product_id).filter(Boolean);
    if (ids.length && await one(`SELECT id FROM crm_products WHERE workspace_id=? AND project_id=? AND kind='gift_card' AND id IN (${ids.map(() => '?').join(',')}) LIMIT 1`, [scope.workspaceId, scope.projectId, ...ids])) fail(400, 'Coupons cannot be used on an order that contains a gift card');
    coupon = await couponForPricing(scope, input.coupon_code);
  }
  const priced = priceFor(ctx, { items, delivery, state: ship.state, country: ship.country, coupon, city: ship.city, zip: ship.zip });
  const resumed = input.gift_code ? await one('SELECT id FROM crm_orders WHERE project_id=? AND workspace_id=? AND request_key=?', [scope.projectId, scope.workspaceId, requestKey]) : null; // a retry of the same checkout skips the preview: its card may already be spent
  if (input.gift_code && !resumed) { // W6.2 D-A6-039: a bad code stops the checkout before any order exists
    const gids = items.map((i) => i.product_id).filter(Boolean);
    if (gids.length && await one(`SELECT id FROM crm_products WHERE workspace_id=? AND project_id=? AND kind='gift_card' AND id IN (${gids.map(() => '?').join(',')}) LIMIT 1`, [scope.workspaceId, scope.projectId, ...gids])) fail(400, 'A gift card cannot pay for an order that contains a gift card');
    await previewGift(scope, input.gift_code, priced.total);
  }
  const order = await txRetry(async (db) => {
    const prior = await db.get('SELECT * FROM crm_orders WHERE project_id=? AND request_key=?', [scope.projectId, requestKey]);
    if (prior) return prior;
    let c = customer.email
      ? await db.get('SELECT * FROM crm_contacts WHERE workspace_id=? AND project_id=? AND email=? AND merged_into_id IS NULL AND deleted_at IS NULL LIMIT 1', [scope.workspaceId, scope.projectId, customer.email])
      : null;
    if (!c) c = await createContact(db, scope, { name: customer.name, email: customer.email, phone: customer.phone, source: 'order form' });
    if (isPlaceholderReason(customer.emailClassified?.reason)) await recordPlaceholderIfNeeded(db, scope, c.id, customer.emailClassified, customer.emailRaw);
    const number = await nextOrderNumber(db, scope);
    const ins = await db.run(`INSERT INTO crm_orders (workspace_id, project_id, number, contact_id, link_id, source, status, delivery, ship_name, ship_line1, ship_line2, ship_city, ship_state, ship_zip, ship_country, subtotal_cents, discount_cents, shipping_cents, fees_cents, tax_cents, total_cents, coupon_code, notes, request_key, created_by)
      VALUES (?,?,?,?,?,?,'pending',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [scope.workspaceId, scope.projectId, number, c.id, linkId, source, delivery, ship.name, ship.line1, ship.line2, ship.city, ship.state, ship.zip, ship.country, priced.subtotal.toString(), priced.discount.toString(), priced.shipping.toString(), priced.fees.toString(), priced.tax.toString(), priced.total.toString(), coupon?.code || '', notes, requestKey, scope.userId ?? null]);
    let pos = 0;
    for (const l of priced.lines) {
      await db.run('INSERT INTO crm_order_lines (workspace_id, project_id, order_id, position, kind, product_id, price_id, description, quantity_milli, unit_price_cents, taxable, line_total_cents) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        [scope.workspaceId, scope.projectId, ins.insertId, pos++, l.kind, l.product_id, l.price_id, l.description, l.quantity_milli.toString(), l.unit_price_cents.toString(), l.taxable, l.line_total_cents.toString()]);
    }
    await recordGiftSales(db, scope, ins.insertId, gift);
    await activity(db, scope, 'order.created', ins.insertId, `${number} ${money(priced.total)}`);
    await emitEvent(db, scope, 'order_form_submission', c.id, { order_id: Number(ins.insertId), order_number: number, link_id: linkId, total_cents: Number(priced.total) });
    return db.get('SELECT * FROM crm_orders WHERE id=? AND workspace_id=?', [ins.insertId, scope.workspaceId]);
  });
  if (order.status !== 'pending') fail(409, `Order ${order.number} is already ${order.status}`);
  await ensureSweepJob(); // abandoned checkouts, late fees and holds are checked hourly
  try { await ensureOrderInvoice(scope, order); }
  catch (e) {
    const cur = await one('SELECT document_id FROM crm_orders WHERE id=? AND workspace_id=?', [order.id, scope.workspaceId]);
    if (cur?.document_id) await voidDocument(scope, { document_id: cur.document_id }).catch(() => {});
    await q("UPDATE crm_orders SET status='canceled', canceled_at=NOW() WHERE id=? AND workspace_id=? AND status='pending'", [order.id, scope.workspaceId]);
    throw e;
  }
  const fresh = await one('SELECT document_id FROM crm_orders WHERE id=? AND workspace_id=?', [order.id, scope.workspaceId]);
  if (later) { // no processor page: the order waits, unpaid, until the team marks it paid
    await q("UPDATE crm_orders SET pay_method='manual' WHERE id=? AND workspace_id=? AND status='pending'", [order.id, scope.workspaceId]);
    return { order_id: Number(order.id), number: order.number, url: successUrl || null, total_cents: Number(order.total_cents), pay_later: true };
  }
  let giftPaid = null;
  if (input.gift_code) { // W6.2 D-A6-039: the gift card pays first, the processor takes only what is left
    try { giftPaid = await applyGiftToInvoice(scope, { documentId: fresh.document_id, code: input.gift_code, requestKey }); }
    catch (e) {
      await reverseGiftPayments(scope, fresh.document_id).catch(() => {});
      await voidDocument(scope, { document_id: fresh.document_id }).catch(() => {});
      await q("UPDATE crm_orders SET status='canceled', canceled_at=NOW() WHERE id=? AND workspace_id=? AND status='pending'", [order.id, scope.workspaceId]);
      throw e;
    }
    await q('UPDATE crm_orders SET gift_cents=? WHERE id=? AND workspace_id=?', [String(giftPaid.applied_cents), order.id, scope.workspaceId]);
    if (giftPaid.rest_cents === 0) { // the card covered it all: no processor page, the order is paid
      await settleOrderForDocument(scope, fresh.document_id);
      return { order_id: Number(order.id), number: order.number, url: successUrl || null, total_cents: Number(order.total_cents), gift_cents: giftPaid.applied_cents, paid: true };
    }
  }
  let pay;
  try { pay = await startInvoicePayment(scope, { document_id: fresh.document_id, request_key: requestKey }, { channel, source: 'order', linkId, orderId: order.id, successUrl, cancelUrl }); }
  catch (e) { if (giftPaid) await reverseGiftPayments(scope, fresh.document_id).catch(() => {}); throw e; } // the card page did not start: the balance goes back on the card
  return { order_id: Number(order.id), number: order.number, url: pay.url, total_cents: Number(order.total_cents), ...(giftPaid ? { gift_cents: giftPaid.applied_cents } : {}) };
}
// The order's invoice, built step by step so a stopped run resumes: draft -> lines -> coupon -> issued. The invoice engine's own
// total must equal the order's quoted total, or the order is cancelled and nothing is billed.
async function ensureOrderInvoice(scope, order) {
  let docId = order.document_id;
  if (!docId) {
    const rate = await rateOfOrder(scope, order);
    const d = await createDocument(scope, { kind: 'invoice', contact_id: order.contact_id, title: `Order ${order.number}`, tax_rate: (rate / 100).toFixed(2) });
    docId = d.id;
    await q('UPDATE crm_orders SET document_id=? WHERE id=? AND workspace_id=? AND document_id IS NULL', [docId, order.id, scope.workspaceId]);
  }
  const doc = await one('SELECT * FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=?', [docId, scope.workspaceId, scope.projectId]);
  if (doc.status !== 'draft') return doc;
  const lines = await q('SELECT * FROM crm_order_lines WHERE order_id=? AND workspace_id=? ORDER BY position', [order.id, scope.workspaceId]);
  const have = Number((await one('SELECT COUNT(*) AS n FROM crm_document_lines WHERE document_id=? AND workspace_id=?', [docId, scope.workspaceId])).n);
  for (let i = have; i < lines.length; i++) {
    const l = lines[i];
    await addLine(scope, { document_id: docId, description: l.description, quantity: quantityText(l.quantity_milli), unit_price: dollarsText(l.unit_price_cents), taxable: l.taxable ? '1' : '0', ...(l.product_id ? { product_id: l.product_id } : {}), ...(l.price_id ? { price_id: l.price_id } : {}) });
  }
  if (order.coupon_code && !doc.coupon_id) await applyCoupon(scope, { document_id: docId, code: order.coupon_code });
  const ready = await one('SELECT total_cents FROM crm_documents WHERE id=? AND workspace_id=?', [docId, scope.workspaceId]);
  if (BigInt(ready.total_cents) !== BigInt(order.total_cents)) {
    await voidDocument(scope, { document_id: docId }).catch(() => {});
    await q("UPDATE crm_orders SET status='canceled', canceled_at=NOW() WHERE id=? AND workspace_id=?", [order.id, scope.workspaceId]);
    fail(500, 'The order total did not match the invoice total, so nothing was billed. Try again.');
  }
  await finalize(scope, { document_id: docId });
  return one('SELECT * FROM crm_documents WHERE id=? AND workspace_id=?', [docId, scope.workspaceId]);
}
async function rateOfOrder(scope, order) {
  const ctx = await loadStore(scope);
  return rateFor({ regions: ctx.regions, taxZones: ctx.taxZones, state: order.ship_state, country: order.ship_country || 'US', delivery: order.delivery, defaultRateBp: ctx.defaultRateBp, locations: ctx.locations, city: order.ship_city, zip: order.ship_zip });
}

// ---------------------------------------------------------------------------------------------- after the money
// Called inside settleTransaction's transaction when the order's payment succeeded.
export async function orderPaid(db, scope, t, doc) {
  const o = await db.get('SELECT * FROM crm_orders WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [t.order_id, scope.workspaceId, scope.projectId]);
  if (!o || o.status === 'paid') return null;
  await db.run("UPDATE crm_orders SET status='paid', paid_at=NOW() WHERE id=? AND workspace_id=?", [o.id, scope.workspaceId]);
  if (o.link_id) await db.run('UPDATE crm_pay_links SET uses=uses+1 WHERE id=? AND workspace_id=?', [o.link_id, scope.workspaceId]);
  await activity(db, scope, 'order.paid', o.id, `${o.number} ${money(o.total_cents)}`);
  await afterOrderPaid(db, scope, o); // stock and gift cards
  // GHL-204 (Batch C, flag on only): a paid order grants the offers whose catalog price was bought.
  if (config.crm.membershipOfferPurchase) await (await import('../memberships/purchase.js')).grantPurchasedOffers(db, scope, o);
  await emitEvent(db, scope, 'order_submitted', o.contact_id, { order_id: Number(o.id), order_number: o.number, link_id: o.link_id ? Number(o.link_id) : null, total_cents: Number(o.total_cents), document_id: doc?.id ? Number(doc.id) : null, delivery: o.delivery });
  const contact = await db.get('SELECT id, name, email, phone FROM crm_contacts WHERE id=? AND workspace_id=?', [o.contact_id, scope.workspaceId]);
  if (contact) {
    const store = await db.get('SELECT pickup_instructions FROM crm_store_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
    const biz = await db.get('SELECT business_name FROM crm_payment_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
    const lines = await db.all("SELECT description, quantity_milli, line_total_cents FROM crm_order_lines WHERE order_id=? AND workspace_id=? ORDER BY position", [o.id, scope.workspaceId]);
    const body = `Hello ${String(contact.name).split(/\s+/)[0] || 'there'},\n\nThank you for your order ${o.number}${biz?.business_name ? ` with ${biz.business_name}` : ''}. We received your payment of ${money(o.total_cents)}.\n\n${lines.map((l) => `${quantityText(l.quantity_milli)} x ${l.description}: ${money(l.line_total_cents)}`).join('\n')}\n\n${o.delivery === 'pickup' ? `Pickup: ${store?.pickup_instructions || 'We will contact you when it is ready.'}` : o.delivery === 'ship' ? `Shipping to: ${[o.ship_name, o.ship_line1, o.ship_city, o.ship_state, o.ship_zip].filter(Boolean).join(', ')}` : ''}`.trim();
    const prefs = await getPrefs(scope, db);
    const tl = taxLine(prefs, Number(o.tax_cents) > 0 ? money(o.tax_cents) : '');
    const custom = await customerMessage(db, scope, 'order_confirmed', {
      first_name: String(contact.name).split(/\s+/)[0] || 'there', order_number: o.number, amount: money(o.total_cents), business: biz?.business_name || '', tax_line: tl,
      items: lines.map((l) => `${quantityText(l.quantity_milli)} x ${l.description}: ${money(l.line_total_cents)}`).join('\n'),
    }, { subject: `Order ${o.number} confirmed`, body: tl ? `${body}\n\n${tl}` : body });
    if (custom) {
      const msg = await queueMoneyMessage(db, scope, contact, { channel: 'email', subject: custom.subject, body: custom.body });
      if (msg.message_id) await db.run('UPDATE crm_orders SET confirmed_at=NOW() WHERE id=? AND workspace_id=?', [o.id, scope.workspaceId]);
    }
  }
  await teamAlert(db, scope, 'order_paid', { title: `Order ${o.number} paid`, body: `${contact?.name || 'A customer'} paid ${money(o.total_cents)}`, url: `/crm/payments?project=${scope.projectId}&tab=orders&order=${o.id}` });
  return { order_id: Number(o.id) };
}
// W6.2: an order whose invoice was paid in full without the processor (a gift card) is marked paid here. Idempotent: orderPaid does
// nothing for an order that is already paid.
export async function settleOrderForDocument(scope, documentId) {
  return tx(async (db) => {
    const o = await db.get("SELECT id FROM crm_orders WHERE document_id=? AND workspace_id=? AND project_id=? AND status='pending' FOR UPDATE", [documentId, scope.workspaceId, scope.projectId]);
    if (!o) return null;
    const doc = await db.get('SELECT * FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=?', [documentId, scope.workspaceId, scope.projectId]);
    if (!doc || doc.status !== 'paid') return null;
    return orderPaid(db, scope, { order_id: o.id }, doc);
  });
}
// W6.2 D-A6-018: the team collected the money outside the processor (cash, check, card at the door). Records it on the order's invoice
// and marks the order paid, once. A second call with the same request key changes nothing.
export async function markOrderPaid(scope, input) {
  const o = await one('SELECT * FROM crm_orders WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.order_id, 'Order'), scope.workspaceId, scope.projectId]);
  if (!o) fail(404, 'Order not found');
  if (o.status === 'paid') return { id: Number(o.id), status: 'paid', replay: true };
  if (o.status !== 'pending') fail(409, `This order is ${o.status}`);
  if (o.pay_method !== 'manual') fail(409, 'This order is paid through the processor. Wait for the payment to arrive.');
  const d = await one('SELECT id, total_cents, paid_cents, credited_cents FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=?', [o.document_id, scope.workspaceId, scope.projectId]);
  if (!d) fail(404, 'The order has no invoice');
  const left = BigInt(d.total_cents) - BigInt(d.paid_cents) - BigInt(d.credited_cents ?? 0);
  if (left > 0n) await recordPayment(scope, { document_id: d.id, amount: dollarsText(left), method: input.method, reference: input.reference, received_on: input.received_on, request_key: input.request_key }, { skipIncompleteGate: true }); // a checkout invoice has no due date; the gate is for builder invoices
  await settleOrderForDocument(scope, d.id);
  return { id: Number(o.id), status: 'paid' };
}
export async function orderRefunded(db, scope, t, status) {
  if (status === 'refunded') await db.run("UPDATE crm_orders SET status='refunded' WHERE id=? AND workspace_id=? AND status='paid'", [t.order_id, scope.workspaceId]);
}

// ---------------------------------------------------------------------------------------------- staff
export async function listOrders(scope, { status = '', fulfillment = '', limit = 200 } = {}) {
  const args = [scope.workspaceId, scope.projectId]; let w = '';
  if (ORDER_STATUSES.includes(status)) { w += ' AND o.status=?'; args.push(status); }
  if (['unfulfilled', 'fulfilled', 'returned'].includes(fulfillment)) { w += ' AND o.fulfillment=?'; args.push(fulfillment); }
  return q(`SELECT o.*, c.name AS contact_name, d.number AS document_number FROM crm_orders o LEFT JOIN crm_contacts c ON c.id=o.contact_id AND c.workspace_id=o.workspace_id
    LEFT JOIN crm_documents d ON d.id=o.document_id AND d.workspace_id=o.workspace_id WHERE o.workspace_id=? AND o.project_id=?${w} ORDER BY o.id DESC LIMIT ${Math.min(Math.max(Number(limit) || 200, 1), 500)}`, args);
}
export async function readOrder(scope, id) {
  const o = await one('SELECT o.*, c.name AS contact_name, c.email AS contact_email FROM crm_orders o LEFT JOIN crm_contacts c ON c.id=o.contact_id AND c.workspace_id=o.workspace_id WHERE o.id=? AND o.workspace_id=? AND o.project_id=?', [idOf(id, 'Order'), scope.workspaceId, scope.projectId]);
  if (!o) fail(404, 'Order not found');
  const lines = await q('SELECT * FROM crm_order_lines WHERE order_id=? AND workspace_id=? ORDER BY position', [o.id, scope.workspaceId]);
  const transactions = await q('SELECT id, status, amount_cents, refunded_cents, provider_ref, created_at FROM crm_pay_transactions WHERE order_id=? AND workspace_id=? ORDER BY id', [o.id, scope.workspaceId]);
  return { ...o, lines, transactions, document: o.document_id ? await readDocument(scope, o.document_id).catch(() => null) : null };
}
export async function fulfillOrder(scope, input) {
  const tracking = str(input.tracking_number, { max: 80, label: 'Tracking number' });
  return tx(async (db) => {
    const o = await db.get('SELECT * FROM crm_orders WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.order_id, 'Order'), scope.workspaceId, scope.projectId]);
    if (!o) fail(404, 'Order not found');
    if (o.status !== 'paid') fail(409, o.status === 'pending' ? 'This order is not paid yet' : `This order is ${o.status}`);
    if (o.fulfillment === 'fulfilled') return { id: Number(o.id), fulfillment: 'fulfilled', replay: true };
    await db.run("UPDATE crm_orders SET fulfillment='fulfilled', fulfilled_at=NOW(), tracking_number=? WHERE id=? AND workspace_id=?", [tracking, o.id, scope.workspaceId]);
    await activity(db, scope, 'order.fulfilled', o.id, `${o.number}${tracking ? ` tracking ${tracking}` : ''}`);
    await emitEvent(db, scope, 'order_fulfilled', o.contact_id, { order_id: Number(o.id), order_number: o.number, delivery: o.delivery, tracking_number: tracking });
    const contact = await db.get('SELECT id, name, email, phone FROM crm_contacts WHERE id=? AND workspace_id=?', [o.contact_id, scope.workspaceId]);
    if (contact) {
      const pickup = o.delivery === 'pickup'; const first = String(contact.name).split(/\s+/)[0] || 'there';
      const phrase = pickup ? 'is ready for pickup' : 'has shipped'; const sentence = pickup ? 'is ready for pickup.' : 'is on its way.'; const trackingLine = tracking ? `\nTracking number: ${tracking}` : '';
      const m = await customerMessage(db, scope, 'order_fulfilled', { first_name: first, order_number: o.number, status_phrase: phrase, status_sentence: sentence, tracking_line: trackingLine },
        { subject: `Order ${o.number} ${phrase}`, body: `Hello ${first},\n\nYour order ${o.number} ${sentence}${trackingLine}` });
      if (m) await queueMoneyMessage(db, scope, contact, { channel: 'email', subject: m.subject, body: m.body });
    }
    return { id: Number(o.id), fulfillment: 'fulfilled' };
  });
}
export async function cancelOrder(scope, input) {
  const o = await one('SELECT * FROM crm_orders WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.order_id, 'Order'), scope.workspaceId, scope.projectId]);
  if (!o) fail(404, 'Order not found');
  if (o.status !== 'pending') fail(409, o.status === 'paid' ? 'A paid order is refunded, not canceled' : `This order is ${o.status}`);
  if (o.document_id) { await reverseGiftPayments(scope, o.document_id); await voidDocument(scope, { document_id: o.document_id }); } // W6.2: a gift card that paid part of it gets its money back
  await q("UPDATE crm_orders SET status='canceled', canceled_at=NOW() WHERE id=? AND workspace_id=? AND status='pending'", [o.id, scope.workspaceId]);
  await q("UPDATE crm_pay_transactions SET status='canceled' WHERE order_id=? AND workspace_id=? AND status='pending'", [o.id, scope.workspaceId]);
  return { id: Number(o.id), status: 'canceled' };
}
