// Price catalog and coupon codes for Payments (GHL parity lane 6, migration 272). Integer cents everywhere.
//   Prices   a product can carry several priced options, one-time or recurring ("every 2 weeks"). Picking one on a draft
//            invoice or estimate copies its amount into the line (price_id remembers where it came from), so editing a
//            price never changes a document. Nothing here bills on a schedule: a recurring price is a line amount plus its
//            interval text. Recurring invoices are src/crm/recurring-invoices.js.
//   Coupons  percent or fixed, a start and end day (the end day is included), a total use limit, once per customer and an
//            optional list of products. Applying one freezes its kind and value on the document and reserves one use
//            (crm_coupon_redemptions). The discount comes off the subtotal together with any typed discount, and tax is
//            figured on what is left (payments.js totals). Removing the coupon, voiding or deleting the document gives the
//            use back. A coupon limited to products discounts only those lines.
import crypto from 'node:crypto';
import { q } from '../db.js';
import { emitEvent } from './events.js';
import { tx, txRetry, fail, str, idOf, activity } from './store.js';
import { centsOf, money, ownedDoc, recompute } from './payments.js';
import { businessDay } from '../field/store.js';
import { COUPON_KINDS, PRICE_KINDS, INTERVAL_UNITS, percentBp, couponCode, couponProblem, validDate } from './pay-math.js';

const flag = (v) => (['1', 'true', 'on', true, 1].includes(v) ? 1 : 0);
const dayOf = (v, label) => {
  if (v == null || v === '') return null;
  if (!validDate(v)) fail(400, `${label} must be a valid date`);
  return String(v);
};
const asDay = (v) => (v == null ? null : String(v instanceof Date ? v.toISOString() : v).slice(0, 10));

// ---------- prices ----------
export function intervalText(price) {
  if (!price || price.kind !== 'recurring') return '';
  const n = Number(price.interval_count) || 1;
  return n === 1 ? `every ${price.interval_unit}` : `every ${n} ${price.interval_unit}s`;
}
// The text a line takes from a catalog price: "Gutter cleaning - Monthly plan (every month)".
export function priceLabel(product, price) {
  const base = [product?.name, price.label].filter(Boolean).join(' - ');
  const every = intervalText(price);
  return every ? `${base} (${every})` : base;
}
export async function listPrices(scope, { productId = null, archived = false, office } = {}) {
  const args = [scope.workspaceId, scope.projectId]; let w = '';
  if (productId) { w = ' AND product_id=?'; args.push(idOf(productId, 'Product')); }
  if (office !== undefined) {
    w += ' AND EXISTS (SELECT 1 FROM crm_products p WHERE p.id=crm_prices.product_id AND p.workspace_id=crm_prices.workspace_id AND p.project_id=crm_prices.project_id AND (p.location_id IS NULL OR p.location_id=?))';
    args.push(office);
  }
  return q(`SELECT * FROM crm_prices WHERE workspace_id=? AND project_id=?${w} AND archived_at IS ${archived ? 'NOT ' : ''}NULL ORDER BY product_id, id LIMIT 1000`, args);
}
export async function savePrice(scope, input) {
  const kind = PRICE_KINDS.includes(input.kind) ? input.kind : 'one_time';
  const amount = centsOf(input.amount, 'Amount');
  const compare = input.compare_at !== undefined && input.compare_at !== '' ? centsOf(input.compare_at, 'Compare-at price') : null;
  if (compare != null && compare <= amount) fail(400, 'The compare-at price must be higher than the price');
  let unit = null; let count = 1;
  if (kind === 'recurring') {
    unit = INTERVAL_UNITS.includes(input.interval_unit) ? input.interval_unit : fail(400, 'Choose weeks, months or years');
    count = Number(input.interval_count || 1);
    if (!Number.isInteger(count) || count < 1 || count > 52) fail(400, 'Every N must be a whole number from 1 to 52');
  }
  const label = str(input.label, { max: 80, label: 'Price name' });
  const hasCost = input.cost !== undefined; // W6.2 D-A6-036: the cost of this variant; absent on an edit = keep, blank = clear
  const cost = hasCost && input.cost !== '' && input.cost !== null ? centsOf(input.cost, 'Cost') : null;
  return tx(async (db) => {
    const p = await db.get('SELECT id FROM crm_products WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.product_id, 'Product'), scope.workspaceId, scope.projectId]);
    if (!p) fail(404, 'Product not found');
    if (input.price_id) {
      const row = await db.get('SELECT id FROM crm_prices WHERE id=? AND workspace_id=? AND project_id=? AND product_id=?', [idOf(input.price_id, 'Price'), scope.workspaceId, scope.projectId, p.id]);
      if (!row) fail(404, 'Price not found');
      await db.run('UPDATE crm_prices SET label=?, kind=?, amount_cents=?, compare_at_cents=?, interval_unit=?, interval_count=?, archived_at=?, cost_cents=IF(?, ?, cost_cents) WHERE id=? AND workspace_id=? AND project_id=?',
        [label, kind, amount.toString(), compare == null ? null : compare.toString(), unit, count, flag(input.archived) ? new Date() : null, hasCost ? 1 : 0, cost == null ? null : cost.toString(), row.id, scope.workspaceId, scope.projectId]);
      return { id: Number(row.id) };
    }
    const n = Number((await db.get('SELECT COUNT(*) AS n FROM crm_prices WHERE workspace_id=? AND project_id=? AND product_id=? AND archived_at IS NULL', [scope.workspaceId, scope.projectId, p.id])).n);
    if (n >= 20) fail(400, 'Use up to 20 prices per product');
    const r = await db.run('INSERT INTO crm_prices (workspace_id, project_id, product_id, label, kind, amount_cents, compare_at_cents, interval_unit, interval_count, cost_cents) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, p.id, label, kind, amount.toString(), compare == null ? null : compare.toString(), unit, count, cost == null ? null : cost.toString()]);
    await activity(db, scope, 'price.created', r.insertId, `${label || 'Price'} ${money(amount)}${kind === 'recurring' ? ` ${intervalText({ kind, interval_unit: unit, interval_count: count })}` : ''}`);
    return { id: r.insertId };
  });
}

// ---------- coupons ----------
export const couponState = (c, today) => {
  if (c.archived_at) return 'archived';
  if (asDay(c.starts_on) && today < asDay(c.starts_on)) return 'scheduled';
  if (asDay(c.ends_on) && today > asDay(c.ends_on)) return 'expired';
  return 'active';
};
const parseIds = (v) => { try { const x = v ? JSON.parse(v) : null; return Array.isArray(x) && x.length ? x.map(Number) : null; } catch { return null; } };
export async function listCoupons(scope, { status = '' } = {}) {
  const today = businessDay().date;
  const rows = await q(`SELECT c.*, (SELECT COUNT(*) FROM crm_coupon_redemptions r WHERE r.coupon_id=c.id AND r.workspace_id=c.workspace_id AND r.project_id=c.project_id AND r.released_at IS NULL) AS used
    FROM crm_coupons c WHERE c.workspace_id=? AND c.project_id=? ORDER BY c.id DESC LIMIT 500`, [scope.workspaceId, scope.projectId]);
  const out = rows.map((c) => ({ ...c, used: Number(c.used), state: couponState(c, today), product_ids: parseIds(c.product_ids), price_ids: parseIds(c.price_ids) }));
  return status ? out.filter((c) => c.state === status) : out;
}
function randomCode() {
  const A = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; const b = crypto.randomBytes(8);
  let s = ''; for (let i = 0; i < 8; i++) s += A[b[i] % A.length];
  return s;
}
export async function saveCoupon(scope, input) {
  const name = str(input.name, { max: 80, min: 1, label: 'Coupon name' });
  const code = input.code ? couponCode(input.code) : randomCode();
  const kind = COUPON_KINDS.includes(input.kind) ? input.kind : fail(400, 'Choose percent or fixed amount');
  const bp = kind === 'percent' ? percentBp(input.percent, 'Percent off') : null;
  const amount = kind === 'fixed' ? centsOf(input.amount, 'Amount off') : 0n;
  if (kind === 'fixed' && amount <= 0n) fail(400, 'Amount off must be more than zero');
  const startsOn = dayOf(input.starts_on, 'Start date'); const endsOn = dayOf(input.ends_on, 'End date');
  if (startsOn && endsOn && endsOn < startsOn) fail(400, 'The end date is before the start date');
  let max = null;
  if (input.max_redemptions !== undefined && input.max_redemptions !== '') {
    max = Number(input.max_redemptions);
    if (!Number.isInteger(max) || max < 1 || max > 1000000) fail(400, 'The use limit is a whole number of 1 or more');
  }
  const ids = [...new Set((Array.isArray(input.product_ids) ? input.product_ids : input.product_ids ? [input.product_ids] : []).map((x) => idOf(x, 'Product')))];
  // W6.2 GHL-160: the coupon can also be limited to catalog prices (variants), not only whole products.
  const priceIds = [...new Set((Array.isArray(input.price_ids) ? input.price_ids : input.price_ids ? [input.price_ids] : []).map((x) => idOf(x, 'Price')))];
  return txRetry(async (db) => {
    if (ids.length) {
      const have = await db.all(`SELECT id FROM crm_products WHERE workspace_id=? AND project_id=? AND id IN (${ids.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...ids]);
      if (have.length !== ids.length) fail(404, 'A selected product was not found');
    }
    if (priceIds.length) {
      const have = await db.all(`SELECT id FROM crm_prices WHERE workspace_id=? AND project_id=? AND id IN (${priceIds.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...priceIds]);
      if (have.length !== priceIds.length) fail(404, 'A selected price was not found');
    }
    const dupe = await db.get('SELECT id FROM crm_coupons WHERE project_id=? AND workspace_id=? AND code=? AND id<>?', [scope.projectId, scope.workspaceId, code, input.coupon_id ? idOf(input.coupon_id, 'Coupon') : 0]);
    if (dupe) fail(409, `The code ${code} is already used by another coupon`);
    const vals = [name, code, kind, bp, amount.toString(), startsOn, endsOn, max, flag(input.once_per_customer), ids.length ? JSON.stringify(ids) : null, priceIds.length ? JSON.stringify(priceIds) : null];
    if (input.coupon_id) {
      const c = await db.get('SELECT id FROM crm_coupons WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.coupon_id, 'Coupon'), scope.workspaceId, scope.projectId]);
      if (!c) fail(404, 'Coupon not found');
      // A coupon already on a document keeps the kind and value it was applied with (frozen on the document).
      await db.run('UPDATE crm_coupons SET name=?, code=?, kind=?, percent_bp=?, amount_cents=?, starts_on=?, ends_on=?, max_redemptions=?, once_per_customer=?, product_ids=?, price_ids=?, archived_at=? WHERE id=? AND workspace_id=? AND project_id=?',
        [...vals, flag(input.archived) ? new Date() : null, c.id, scope.workspaceId, scope.projectId]);
      return { id: Number(c.id), code };
    }
    const r = await db.run('INSERT INTO crm_coupons (workspace_id, project_id, name, code, kind, percent_bp, amount_cents, starts_on, ends_on, max_redemptions, once_per_customer, product_ids, price_ids, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, ...vals, scope.userId ?? null]);
    await activity(db, scope, 'coupon.created', r.insertId, `${code} ${kind === 'percent' ? `${(bp / 100).toFixed(2)}%` : money(amount)}`);
    return { id: r.insertId, code };
  });
}

// Active reservations of a coupon on documents other than `exceptDocId`. Locking reads so two applies at once see each other.
async function useCounts(db, scope, couponId, contactId, exceptDocId) {
  const all = await db.get('SELECT COUNT(*) AS n FROM crm_coupon_redemptions WHERE workspace_id=? AND project_id=? AND coupon_id=? AND released_at IS NULL AND document_id<>? FOR UPDATE', [scope.workspaceId, scope.projectId, couponId, exceptDocId]);
  const mine = await db.get('SELECT COUNT(*) AS n FROM crm_coupon_redemptions WHERE workspace_id=? AND project_id=? AND coupon_id=? AND contact_id=? AND released_at IS NULL AND document_id<>? FOR UPDATE', [scope.workspaceId, scope.projectId, couponId, contactId, exceptDocId]);
  return { redeemed: Number(all.n), redeemedByContact: Number(mine.n) };
}
export async function releaseCoupon(db, scope, documentId) {
  await db.run('UPDATE crm_coupon_redemptions SET released_at=CURRENT_TIMESTAMP(3) WHERE workspace_id=? AND project_id=? AND document_id=? AND released_at IS NULL', [scope.workspaceId, scope.projectId, documentId]);
}
const CLEAR = "coupon_id=NULL, coupon_code='', coupon_kind=NULL, coupon_value=0, coupon_products=NULL, coupon_prices=NULL";
export async function applyCoupon(scope, input) {
  const code = couponCode(input.code);
  return txRetry(async (db) => {
    const d = await ownedDoc(db, scope, input.document_id, true);
    if (!['invoice', 'estimate'].includes(d.kind)) fail(400, 'Coupons apply to estimates and invoices');
    if (d.status !== 'draft') fail(409, 'Only a draft can take a coupon');
    const c = await db.get('SELECT * FROM crm_coupons WHERE workspace_id=? AND project_id=? AND code=? FOR UPDATE', [scope.workspaceId, scope.projectId, code]);
    if (!c) fail(404, 'No coupon has that code');
    const counts = await useCounts(db, scope, c.id, d.contact_id, d.id);
    const why = couponProblem(c, { today: businessDay().date, ...counts });
    if (why) fail(409, why);
    const products = parseIds(c.product_ids); const prices = parseIds(c.price_ids);
    if (products || prices) {
      const hit = await db.get(`SELECT id FROM crm_document_lines WHERE document_id=? AND workspace_id=? AND (${[products ? `product_id IN (${products.map(() => '?').join(',')})` : '0', prices ? `price_id IN (${prices.map(() => '?').join(',')})` : '0'].join(' OR ')}) LIMIT 1`, [d.id, scope.workspaceId, ...(products || []), ...(prices || [])]);
      if (!hit) fail(409, 'No line on this document is a product or price this coupon applies to');
    }
    await releaseCoupon(db, scope, d.id); // swapping coupons gives the first use back
    const value = c.kind === 'percent' ? c.percent_bp : c.amount_cents;
    // Keep the typed discount; the coupon's old share (if any) comes off the total before the new share is added.
    await db.run(`UPDATE crm_documents SET discount_cents=discount_cents-coupon_discount_cents, coupon_discount_cents=0, coupon_id=?, coupon_code=?, coupon_kind=?, coupon_value=?, coupon_products=?, coupon_prices=? WHERE id=? AND workspace_id=? AND project_id=?`,
      [c.id, c.code, c.kind, String(value), products ? JSON.stringify(products) : null, prices ? JSON.stringify(prices) : null, d.id, scope.workspaceId, scope.projectId]);
    await db.run('INSERT INTO crm_coupon_redemptions (workspace_id, project_id, coupon_id, document_id, contact_id) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, c.id, d.id, d.contact_id]);
    const t = await recompute(db, await db.get('SELECT * FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=?', [d.id, scope.workspaceId, scope.projectId]));
    const fresh = await db.get('SELECT coupon_discount_cents FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=?', [d.id, scope.workspaceId, scope.projectId]);
    if (Number(fresh.coupon_discount_cents) === 0 && t.lines.length > 0) fail(409, 'This coupon takes nothing off this document'); // rolls the apply back
    await activity(db, scope, 'coupon.applied', d.id, `${c.code} -${money(fresh.coupon_discount_cents)}`);
    await emitEvent(db, scope, 'coupon_code_applied', d.contact_id, { coupon_id: Number(c.id), code: c.code, document_id: Number(d.id), discount_cents: Number(fresh.coupon_discount_cents) }); // wave 2 lane 17
    if (c.max_redemptions != null && counts.redeemed + 1 >= Number(c.max_redemptions)) await emitEvent(db, scope, 'coupon_redemption_limit_reached', d.contact_id, { coupon_id: Number(c.id), code: c.code, limit: Number(c.max_redemptions) });
    return { id: d.id, code: c.code, coupon_discount_cents: Number(fresh.coupon_discount_cents), total_cents: Number(t.total) };
  });
}
export async function removeCoupon(scope, input) {
  return tx(async (db) => {
    const d = await ownedDoc(db, scope, input.document_id, true);
    if (d.status !== 'draft') fail(409, 'Only a draft can change its coupon');
    if (!d.coupon_id) return { id: d.id, removed: false };
    await releaseCoupon(db, scope, d.id);
    await db.run(`UPDATE crm_documents SET discount_cents=discount_cents-coupon_discount_cents, coupon_discount_cents=0, ${CLEAR} WHERE id=? AND workspace_id=? AND project_id=?`, [d.id, scope.workspaceId, scope.projectId]);
    const t = await recompute(db, await db.get('SELECT * FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=?', [d.id, scope.workspaceId, scope.projectId]));
    await activity(db, scope, 'coupon.removed', d.id, d.coupon_code);
    return { id: d.id, removed: true, total_cents: Number(t.total) };
  });
}
// Estimate -> invoice: the coupon and its discount move to the new draft, and the use moves with it (one use, not two).
export async function carryCoupon(db, scope, from, toId) {
  await db.run('UPDATE crm_documents SET coupon_id=?, coupon_code=?, coupon_kind=?, coupon_value=?, coupon_products=?, coupon_prices=?, coupon_discount_cents=? WHERE id=? AND workspace_id=? AND project_id=?',
    [from.coupon_id, from.coupon_code, from.coupon_kind, String(from.coupon_value), from.coupon_products, from.coupon_prices ?? null, String(from.coupon_discount_cents), toId, scope.workspaceId, scope.projectId]);
  await releaseCoupon(db, scope, from.id);
  await db.run('INSERT INTO crm_coupon_redemptions (workspace_id, project_id, coupon_id, document_id, contact_id) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, from.coupon_id, toId, from.contact_id]);
}
// Issuing a draft whose coupon has since passed its end day is refused, with the way out.
export async function assertCouponInDate(db, scope, d) {
  const c = await db.get('SELECT * FROM crm_coupons WHERE id=? AND workspace_id=? AND project_id=?', [d.coupon_id, scope.workspaceId, scope.projectId]);
  if (!c) return;
  const why = couponProblem({ ...c, archived_at: null, max_redemptions: null, once_per_customer: 0 }, { today: businessDay().date });
  if (why) fail(409, `${why}. Remove the coupon from this draft first.`);
}
