// Store rules (GHL parity wave 2, lane 11). Pure: no database. Money is integer cents everywhere.
import crypto from 'node:crypto';
import * as R from './rules.js';
import { bad } from './rules.js';

export const MAX_CENTS = 10000000000; // $100,000,000
// "12", "12.5", "$1,250.00" -> cents. Anything else is refused; never a float.
export function cents(v, label = 'Amount', { allowEmpty = false } = {}) {
  if (v === undefined || v === null || String(v).trim() === '') { if (allowEmpty) return null; bad(`${label} is required`); }
  const s = String(v).replace(/[$,\s]/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) bad(`${label} must be a dollar amount like 12.50`);
  const [w, f = ''] = s.split('.');
  const c = Number(w) * 100 + Number((f + '00').slice(0, 2));
  if (!Number.isSafeInteger(c) || c > MAX_CENTS) bad(`${label} is too large`);
  return c;
}
export const dollars = (c) => `${Math.floor(Number(c) / 100)}.${String(Number(c) % 100).padStart(2, '0')}`;

export function cleanProduct(input) {
  const name = R.text(input.name, { max: 160, min: 1, label: 'Product name' });
  const price = cents(input.price, 'Price');
  const compare = cents(input.compare_at, 'Compare-at price', { allowEmpty: true });
  if (compare != null && compare <= price) bad('Compare-at price must be more than the price, or left empty');
  const track = R.flag(input.track_stock);
  const stock = track ? R.int(input.stock, { min: 0, max: 1000000, def: 0, label: 'Stock' }) : null;
  return {
    name, slug: R.slugOf(input.slug || name, { max: 80, label: 'Product address' }), description: R.text(input.description, { max: 2000, label: 'Description', multiline: true }),
    image_url: R.mediaUrl(input.image_url, { label: 'Image' }), status: R.pick(input.status, ['draft', 'active', 'archived'], 'draft', 'Status'), price_cents: price, compare_at_cents: compare,
    sku: R.text(input.sku, { max: 60, label: 'SKU' }), taxable: input.taxable === undefined ? 1 : (R.flag(input.taxable) ? 1 : 0), track_stock: track ? 1 : 0, stock,
    requires_shipping: input.requires_shipping === undefined ? 1 : (R.flag(input.requires_shipping) ? 1 : 0), weight_g: R.int(input.weight_g, { min: 0, max: 1000000, def: 0, label: 'Weight in grams' }),
  };
}
// D-A4-039 (flag storeProductDims): length, width, height in millimetres. Blank = not given.
export function cleanDims(input) {
  const mm = (v, label) => (v === '' || v === undefined || v === null ? null : R.int(v, { min: 1, max: 100000, label: `${label} in mm` }));
  return { length_mm: mm(input.length_mm, 'Length'), width_mm: mm(input.width_mm, 'Width'), height_mm: mm(input.height_mm, 'Height') };
}
export function cleanVariant(input) {
  return { name: R.text(input.name, { max: 80, min: 1, label: 'Option name' }), sku: R.text(input.sku, { max: 60, label: 'SKU' }), price_cents: cents(input.price, 'Option price'), stock: input.stock === '' || input.stock === undefined ? null : R.int(input.stock, { min: 0, max: 1000000, label: 'Stock' }) };
}

// ----- shipping -----
export const RATE_KINDS = ['flat', 'by_total', 'by_weight', 'free_over'];
const REGION = /^(?:\*|[A-Z]{2}(?:-[A-Z0-9]{1,3})?)$/;
const US_ZIP_REGION = /^US(?:-[A-Z]{2})?:[0-9]{5}$/;
const zip5 = (postal) => /^([0-9]{5})(?:-[0-9]{4})?$/.exec(String(postal ?? '').trim())?.[1] || '';
export function cleanRegions(v, { zipZones = false } = {}) {
  const list = String(v ?? '*').split(',').map((x) => x.trim().toUpperCase()).filter(Boolean);
  if (!list.length || list.length > 60) bad('List up to 60 regions, like US-KY, US, or * for everywhere else');
  const qualified = list.some((r) => r.includes(':'));
  if (qualified) {
    if (!zipZones) bad('ZIP-limited shipping zones are not enabled');
    if (!list.every((r) => US_ZIP_REGION.test(r))) bad('For a ZIP-limited zone, use only US ZIP rules like US-KY:40509 or US:06460. Put broader regions in a separate zone.');
  } else {
    for (const r of list) if (!REGION.test(r)) bad(`"${r}" is not a region. Use US-KY, US, or *`);
  }
  const value = list.join(',');
  if (value.length > 500) bad('The zone regions can use up to 500 characters');
  return value;
}
export function cleanRate(input) {
  const kind = R.pick(input.kind, RATE_KINDS, 'flat', 'Rate kind');
  const maxG = (v, label) => (v === '' || v === undefined || v === null ? null : R.int(v, { min: 0, max: 10000000, label }));
  const out = {
    name: R.text(input.name, { max: 80, min: 1, label: 'Rate name' }), kind,
    min_total_cents: cents(input.min_total || 0, 'Minimum order', { allowEmpty: true }) ?? 0,
    max_total_cents: input.max_total === '' || input.max_total === undefined ? null : cents(input.max_total, 'Maximum order'),
    min_weight_g: R.int(input.min_weight_g, { min: 0, max: 10000000, def: 0, label: 'Minimum weight' }), max_weight_g: maxG(input.max_weight_g, 'Maximum weight'),
    price_cents: kind === 'free_over' ? 0 : cents(input.price || 0, 'Rate price'),
  };
  if (out.max_total_cents != null && out.max_total_cents < out.min_total_cents) bad('Maximum order must be at least the minimum');
  if (out.max_weight_g != null && out.max_weight_g < out.min_weight_g) bad('Maximum weight must be at least the minimum');
  if (kind === 'free_over' && !out.min_total_cents) bad('Free shipping needs a minimum order amount');
  return out;
}
// An eligible ZIP zone beats a state, then country, then *. A qualified zone never widens to
// a region match, including with the flag off or if checkout has an incomplete ZIP.
export function matchZone(zones, country, region, { postal, zipZones = false } = {}) {
  const c = String(country || 'US').toUpperCase(); const r = String(region || '').toUpperCase();
  const zip = zipZones && c === 'US' ? zip5(postal) : '';
  const score = (z) => {
    const l = String(z.regions).split(',');
    if (l.some((v) => v.includes(':'))) {
      if (!zip) return 0;
      if (r && l.includes(`US-${r}:${zip}`)) return 5;
      return l.includes(`US:${zip}`) ? 4 : 0;
    }
    return (r && l.includes(`${c}-${r}`)) ? 3 : l.includes(c) ? 2 : l.includes('*') ? 1 : 0;
  };
  let best = null; let bs = 0;
  for (const z of zones) { const s = score(z); if (s > bs) { best = z; bs = s; } }
  return best;
}
// The cheapest rate whose ranges hold the order total (cents) and weight (grams).
export function pickRate(rates, totalCents, weightG) {
  const ok = rates.filter((x) => totalCents >= Number(x.min_total_cents) && (x.max_total_cents == null || totalCents <= Number(x.max_total_cents)) && weightG >= Number(x.min_weight_g) && (x.max_weight_g == null || weightG <= Number(x.max_weight_g)));
  return ok.sort((a, b) => Number(a.price_cents) - Number(b.price_cents))[0] || null;
}
// groups: [{ zones: [{ regions, rates: [...] }], subtotal_cents, weight_g }], one per shipping profile in the cart.
export function quoteShipping(groups, dest, { zipZones = false } = {}) {
  let total = 0; const names = [];
  for (const g of groups) {
    const zone = matchZone(g.zones, dest.country, dest.region, { postal: dest.postal, zipZones });
    if (!zone) return { error: 'We do not ship to that address' };
    const rate = pickRate(zone.rates, g.subtotal_cents, g.weight_g);
    if (!rate) return { error: 'No shipping rate fits this order' };
    total += Number(rate.price_cents); names.push(rate.name);
  }
  return { cents: total, label: [...new Set(names)].join(' + ') };
}
export function cleanAddress(a, { required = false } = {}) {
  const x = a && typeof a === 'object' ? a : {};
  const out = { addr1: R.text(x.addr1, { max: 120, label: 'Street address' }), city: R.text(x.city, { max: 80, label: 'City' }), region: R.text(x.region, { max: 40, label: 'State' }).toUpperCase().slice(0, 3), postal: R.text(x.postal, { max: 12, label: 'ZIP code' }), country: (R.text(x.country || 'US', { max: 2, label: 'Country' }) || 'US').toUpperCase() };
  if (!/^[A-Z]{2}$/.test(out.country)) bad('Country is a two-letter code like US');
  if (required && (!out.addr1 || !out.city || !out.region || !out.postal)) bad('Enter the full shipping address');
  return out;
}

// ----- upsells -----
export function cleanUpsell(input) {
  const pct = input.discount_percent === undefined || input.discount_percent === '' ? 0 : Number(input.discount_percent);
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) bad('Discount is a percent from 0 to 100');
  return { headline: R.text(input.headline, { max: 120, label: 'Headline' }), discount_bp: Math.round(pct * 100), active: input.active === undefined ? 1 : (R.flag(input.active) ? 1 : 0) };
}
export const upsellPrice = (unitCents, bp) => Number(unitCents) - Math.floor((Number(unitCents) * Number(bp)) / 10000);

// ----- cart cookie: signed, so a visitor cannot edit another site's cart; it holds ids and counts only, never prices -----
export function encodeCart(secret, siteId, items) {
  const body = Buffer.from(JSON.stringify({ s: Number(siteId), i: items.slice(0, 20).map((x) => [Number(x.product_id), Number(x.variant_id) || 0, Math.min(20, Math.max(1, Number(x.qty) || 1)), x.upsell_id ? Number(x.upsell_id) : 0]) })).toString('base64url');
  return `${body}.${crypto.createHmac('sha256', secret).update(`cart:${body}`).digest('base64url').slice(0, 27)}`;
}
export function decodeCart(secret, siteId, raw) {
  const m = /^([A-Za-z0-9_-]{1,2000})\.([A-Za-z0-9_-]{27})$/.exec(String(raw || ''));
  if (!m) return [];
  const want = crypto.createHmac('sha256', secret).update(`cart:${m[1]}`).digest('base64url').slice(0, 27);
  if (!crypto.timingSafeEqual(Buffer.from(want), Buffer.from(m[2]))) return [];
  try {
    const o = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8'));
    if (Number(o.s) !== Number(siteId) || !Array.isArray(o.i)) return [];
    return o.i.slice(0, 20).map(([p, v, q, u]) => ({ product_id: Number(p), variant_id: Number(v) || 0, qty: Math.min(20, Math.max(1, Number(q) || 1)), upsell_id: Number(u) || 0 })).filter((x) => x.product_id > 0);
  } catch { return []; }
}
