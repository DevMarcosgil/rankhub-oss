// GHL parity W6.5 (native stores): pure rules for spreadsheet bulk edits of products (D-A4-048), store pickup (D-A4-050) and
// product reviews (D-A4-040). No database. Money is integer cents, from the same cents() as the rest of the store.
import * as R from './rules.js';
import { bad } from './rules.js';
import * as SR from './store-rules.js';

export const BULK_MAX = 200;
export const BULK_STATUS = ['draft', 'active'];
export const REVIEW_STATUS = ['pending', 'published', 'hidden'];
// One fixed answer for every way a review's order and email can fail to match, so the reply never shows whether an order exists.
export const REVIEW_MISMATCH = 'We could not match that order number and email to a purchase of this product. Check both and try again.';

// Grid fields are named p_<productId>_price, p_<productId>_stock and p_<productId>_status. Returns one row per product, by id.
export function parseBulkRows(input) {
  const byId = new Map();
  for (const [k, v] of Object.entries(input || {})) {
    const m = /^p_(\d{1,15})_(price|stock|status)$/.exec(k);
    if (!m) continue;
    const id = Number(m[1]);
    const row = byId.get(id) || { id };
    row[m[2]] = v;
    byId.set(id, row);
  }
  if (!byId.size) bad('Nothing to save. Change a price, stock or status first');
  if (byId.size > BULK_MAX) bad(`Save up to ${BULK_MAX} products at a time`);
  return [...byId.values()].sort((a, b) => a.id - b.id).map((r) => ({
    id: r.id,
    price_cents: SR.cents(r.price, `Price for product ${r.id}`),
    stock: r.stock === undefined || r.stock === '' || r.stock === null ? null : R.int(r.stock, { min: 0, max: 1000000, def: 0, label: `Stock for product ${r.id}` }),
    status: R.pick(r.status, BULK_STATUS, 'draft', `Status for product ${r.id}`),
  }));
}

export const PICKUP_OFF = Object.freeze({ enabled: 0, address: '', instructions: '', charge_cents: 0 });
// Stored in the site's settings under "pickup". The charge is a catalog amount the owner sets; it is never taken from the visitor.
export function cleanPickup(input) {
  const x = input && typeof input === 'object' ? input : {};
  const enabled = R.flag(x.enabled) ? 1 : 0;
  const out = {
    enabled,
    address: R.text(x.address, { max: 300, label: 'Pickup address' }),
    instructions: R.text(x.instructions, { max: 500, label: 'Pickup instructions', multiline: true }),
    charge_cents: SR.cents(x.charge === undefined || x.charge === '' ? '0' : x.charge, 'Pickup charge'),
  };
  if (enabled && !out.address) bad('Enter the pickup address before you turn pickup on');
  return out;
}
export function pickupOf(settings) {
  const p = settings && typeof settings === 'object' ? settings.pickup : null;
  if (!p || typeof p !== 'object') return { ...PICKUP_OFF };
  return { enabled: p.enabled ? 1 : 0, address: String(p.address || ''), instructions: String(p.instructions || ''), charge_cents: Math.max(0, Number(p.charge_cents) || 0) };
}

export function cleanReview(input) {
  const x = input && typeof input === 'object' ? input : {};
  const order = Math.trunc(Number(x.order_number ?? x.order_id));
  const product = Math.trunc(Number(x.product_id));
  if (!(order > 0) || order > 1e15) bad(REVIEW_MISMATCH);
  if (!(product > 0) || product > 1e15) bad('Choose the product you bought');
  const email = R.text(x.email, { max: 254, min: 1, label: 'Email' }).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) bad(REVIEW_MISMATCH); // same answer as a wrong email: no hint
  const rating = Number(x.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) bad('Choose a rating from 1 to 5 stars');
  return {
    order_id: order, product_id: product, email, rating,
    author: R.text(x.name, { max: 80, label: 'Name' }),
    title: R.text(x.title, { max: 120, label: 'Title' }),
    body: R.text(x.body, { max: 2000, label: 'Review', multiline: true }),
  };
}
// "4.5 out of 5 from 3 reviews": the text a product card shows. avg is a plain number, never money.
export function ratingText(avg, count) {
  const n = Number(count) || 0;
  return `${(Math.round(Number(avg) * 10) / 10).toFixed(1)} out of 5 from ${n} review${n === 1 ? '' : 's'}`;
}
