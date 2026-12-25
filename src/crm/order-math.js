// The pricing rules of an order (payment link, order form, store checkout), pure: no database, no network. Integer cents, BigInt
// math, half-up rounding, the same rounding the invoice engine (payments.totals) uses, because an order IS an invoice and the
// two must agree to the cent. The checkout works the order out with this, the invoice is built from the result, and the build
// refuses to go on if the invoice's total differs from this one.
//
//   items       what the customer bought: description, quantity_milli, unit_price_cents, taxable, product_id
//   shipping    chosen by the ship-to state: the first active zone that lists it ('*' = every state). A zone can be free over an
//               amount of ITEMS (before any discount). No zone for the state = the order cannot ship there.
//   fees        extra charges (handling, service): fixed, or a percent of the items subtotal; each taxable or not
//   discount    a coupon (src/crm/pay-math.js couponDiscount) over all lines; a coupon limited to products never touches shipping or fees
//   tax         one rate on the order: the ship-to state's rate when one is set, else the project's own rate. Pickup and digital
//               orders use the project's rate. The discount is spread over the taxable lines, exactly as the invoice does.
import { totals } from './payments.js';
import { couponDiscount } from './pay-math.js';
import { lookupRate } from './tax-w63.js'; // W6.3 GHL-09: the project's own rate table, picked by ship-to address

export const STATES = ['AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'DC', 'FL', 'GA', 'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD', 'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ', 'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC', 'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY'];
export const DELIVERY = ['ship', 'pickup', 'none'];
export class OrderRuleError extends Error { constructor(message) { super(message); this.orderRule = true; } }
const bad = (m) => { throw new OrderRuleError(m); };
const big = (v) => BigInt(v ?? 0);
const roundDiv = (n, d) => (n * 2n + d) / (2n * d);

export function stateCode(v) {
  const s = String(v ?? '').trim().toUpperCase();
  return STATES.includes(s) ? s : '';
}
// Lane 1 (migration 330): a zone belongs to one country. US zones list two-letter state codes; another country's zone lists region
// codes (letters, digits, dashes) or * for the whole country.
export const countryCode = (v) => { const s = String(v ?? 'US').trim().toUpperCase() || 'US'; return /^[A-Z]{2}$/.test(s) ? s : ''; };
// "KY, TN OH" -> ['KY','OH','TN']; '*' = every state. Throws on a name that is not a state (US) or not a region code (other countries).
export function parseStates(v, country = 'US') {
  const raw = String(v ?? '').trim();
  if (raw === '*') return ['*'];
  const out = [...new Set(raw.split(/[\s,;]+/).filter(Boolean).map((x) => x.toUpperCase()))];
  const us = (countryCode(country) || 'US') === 'US';
  if (!out.length) bad(us ? 'List at least one state (like KY, TN) or * for every state' : 'List at least one region code or * for the whole country');
  for (const s of out) {
    if (us && !STATES.includes(s)) bad(`${s} is not a two-letter state code`);
    if (!us && !/^[A-Z0-9-]{1,10}$/.test(s)) bad(`${s} is not a region code (letters, digits and dashes, up to 10)`);
  }
  return out.sort();
}
export const zoneFor = (zones, state, country = 'US') => (zones || []).filter((z) => Number(z.active) !== 0 && String(z.country || 'US') === country)
  .sort((a, b) => Number(a.position) - Number(b.position) || Number(a.id) - Number(b.id))
  .find((z) => { const s = String(z.states || '').split(',').map((x) => x.trim()); return s.includes('*') || (state && s.includes(state)); }) || null;
export function shippingCents(zone, itemsSubtotal) {
  if (!zone) return null;
  if (zone.free_over_cents != null && big(itemsSubtotal) >= big(zone.free_over_cents)) return 0n;
  return big(zone.flat_rate_cents);
}
export function feeCents(fee, itemsSubtotal) {
  if (fee.kind === 'percent') return roundDiv(big(itemsSubtotal) * big(fee.percent_bp), 10000n);
  return big(fee.fee_cents);
}
// Order of rules for a shipped order: the per-state rate (US), then the first tax zone that covers the country and region (lowest
// position first; * covers the whole country), then the project's own rate. Pickup and digital orders use the project's rate.
export function rateFor({ regions, taxZones = [], state, country = 'US', delivery, defaultRateBp, locations = null, city = '', zip = '' }) {
  if (delivery === 'ship') {
    // W6.3 GHL-09: with Automatic tax on (locations passed), the most specific row of the owner's rate table for the ship-to address wins. No row: the older rules below.
    if (locations && locations.length) { const hit = lookupRate(locations, { country, state, city, zip }); if (hit) return Number(hit.rate_bp); }
    if (state && country === 'US') {
      const r = (regions || []).find((x) => Number(x.active) !== 0 && x.state === state);
      if (r) return Number(r.rate_bp);
    }
    const z = (taxZones || []).filter((x) => Number(x.active) !== 0 && String(x.country || 'US') === country)
      .sort((a, b) => Number(a.position) - Number(b.position) || Number(a.id) - Number(b.id))
      .find((x) => { const list = String(x.regions || '').split(',').map((v) => v.trim()); return list.includes('*') || (state && list.includes(state)); });
    if (z) return Number(z.rate_bp);
  }
  return Number(defaultRateBp || 0);
}

// -> { lines (each with kind item|shipping|fee), subtotal, discount, shipping, fees, tax, total, rate_bp, zone }  (BigInt cents)
export function priceOrder({ items, delivery = 'none', state = '', country = 'US', store = {}, zones = [], regions = [], taxZones = [], fees = [], coupon = null, defaultRateBp = 0, locations = null, city = '', zip = '' }) {
  if (!Array.isArray(items) || !items.length) bad('The order has nothing in it');
  if (!DELIVERY.includes(delivery)) bad('Choose shipping, pickup or no delivery');
  if (delivery === 'ship' && !Number(store.shipping_enabled)) bad('This store does not ship');
  if (delivery === 'pickup' && !Number(store.pickup_enabled)) bad('This store does not offer pickup');
  const cc = countryCode(country) || bad('Choose a two-letter country code');
  const st = cc === 'US' ? stateCode(state) : String(state ?? '').trim().toUpperCase().slice(0, 10);
  if (delivery === 'ship' && cc === 'US' && !st) bad('Choose the state to ship to');
  const lines = items.map((i) => ({ kind: 'item', description: i.description, quantity_milli: big(i.quantity_milli), unit_price_cents: big(i.unit_price_cents), taxable: Number(i.taxable) ? 1 : 0, product_id: i.product_id ?? null, price_id: i.price_id ?? null }));
  const base = totals(lines.map((l) => ({ ...l })), 0n, 0);
  const itemsSubtotal = base.subtotal;
  let zone = null; let ship = 0n;
  if (delivery === 'ship') {
    zone = zoneFor(zones, st, cc);
    if (!zone) bad(`We do not ship to ${cc === 'US' ? st : [st, cc].filter(Boolean).join(', ')}`);
    ship = shippingCents(zone, itemsSubtotal);
    if (ship > 0n) lines.push({ kind: 'shipping', description: `Shipping (${zone.name})`, quantity_milli: 1000n, unit_price_cents: ship, taxable: Number(store.tax_on_shipping) ? 1 : 0, product_id: null, price_id: null });
  }
  let feeTotal = 0n;
  for (const f of (fees || []).filter((x) => Number(x.active) !== 0)) {
    const c = feeCents(f, itemsSubtotal);
    if (c <= 0n) continue;
    feeTotal += c;
    lines.push({ kind: 'fee', description: String(f.name).slice(0, 120), quantity_milli: 1000n, unit_price_cents: c, taxable: Number(f.taxable) ? 1 : 0, product_id: null, price_id: null });
  }
  const rate = rateFor({ regions, taxZones, state: st, country: cc, delivery, defaultRateBp, locations, city, zip });
  const all = totals(lines.map((l) => ({ ...l })), 0n, 0);
  const discount = coupon ? couponDiscount(coupon, all.lines, all.subtotal) : 0n;
  const t = totals(lines.map((l) => ({ ...l })), discount, rate);
  return { lines: t.lines, subtotal: t.subtotal, discount: t.discount, shipping: ship, fees: feeTotal, tax: t.tax, total: t.total, rate_bp: rate, zone: zone ? { id: zone.id, name: zone.name } : null, state: st, country: cc };
}

// Dollars text for a cents value, the form payments.addLine accepts ("12.34"), and the quantity text it accepts ("2" or "1.5").
export const dollarsText = (cents) => { const c = big(cents); return `${c / 100n}.${String(c % 100n).padStart(2, '0')}`; };
export const quantityText = (milli) => { const m = big(milli); const f = String(m % 1000n).padStart(3, '0').replace(/0+$/, ''); return f ? `${m / 1000n}.${f}` : String(m / 1000n); };
