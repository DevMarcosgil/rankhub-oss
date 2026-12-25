// Merch: pure pricing and inventory math. No database.
// The formulas are the plan's, fixed so every screen shows the same number:
//   markup % = (price - cost) / cost        (§25 — never confused with margin)
//   margin % = (price - cost) / price       (§25)
//   valuation = weighted-average cost       (§14 default; a receipt blends into the item's average)
//   GMROI    = gross margin $ / average inventory at cost   (§39)
// Wave 1 simplification, stated once here: "average inventory at cost" is the item's current
// on-hand valued at its current weighted-average cost. The 13-point month-end snapshot method
// (§39) is a later wave; the formula and its inputs are already separated so it can swap in.
// Pure module: it throws its own error type (same {statusCode, crm} shape the route
// handlers already catch) instead of importing crm/store.js and its database graph.
export class MerchError extends Error {
  constructor(statusCode, message) { super(message); this.statusCode = statusCode; this.crm = true; }
}
export const fail = (status, message) => { throw new MerchError(status, message); };

export const ITEM_TYPES = ['merch', 'stock_room'];
export const MOVEMENT_KINDS = ['receive', 'adjust', 'count', 'price_change', 'sale', 'return', 'transfer'];

// Dollars typed in a form ("49.50") to integer cents, without float drift.
export function dollarsToCents(value, { label = 'Amount' } = {}) {
  const s = String(value ?? '').trim().replace(/^\$/, '').replace(/,/g, '');
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(s)) fail(400, `${label} must be dollars like 49 or 49.50`);
  const [d, c = ''] = s.split('.');
  return Number(d) * 100 + Number(c.padEnd(2, '0'));
}

const round2 = (n) => Math.round(n * 100) / 100;

// null when the ratio has no honest answer (cost unknown, no price) — screens show n/a.
export function markupPct(costCents, priceCents) {
  if (!costCents || costCents <= 0) return null;
  return round2(((priceCents - costCents) / costCents) * 100);
}

export function marginPct(costCents, priceCents) {
  if (!priceCents || priceCents <= 0) return null;
  return round2(((priceCents - costCents) / priceCents) * 100);
}

// Blend a receipt into the item's weighted-average cost, in integer cents.
export function weightedAvgCostCents(oldQty, oldCostCents, addQty, addCostCents) {
  if (!Number.isSafeInteger(oldQty) || oldQty < 0) fail(400, 'On-hand quantity is not valid');
  if (!Number.isSafeInteger(addQty) || addQty <= 0) fail(400, 'Received quantity must be at least 1');
  const totalQty = oldQty + addQty;
  return Math.round((oldQty * oldCostCents + addQty * addCostCents) / totalQty);
}

// Gross margin dollars returned per dollar of inventory carried. null when nothing is carried.
export function gmroi(marginCents, avgInventoryCostCents) {
  if (!avgInventoryCostCents || avgInventoryCostCents <= 0) return null;
  return round2(marginCents / avgInventoryCostCents);
}

// ---------- Shelf v1 (plan §§2-8, §26): roles and the price-change guardrail ----------
// The Walmart rule from the plan: floor staff may mark DOWN within a limit, never up.
// Managers (GM, Assistant GM, Department Head) may raise and may approve counts/POs.
export const SHELF_ROLES = ['gm', 'assistant_gm', 'dept_head', 'dept_employee', 'stocking', 'cashier'];
export const PRICE_REASON_CODES = ['markdown', 'competitor_match', 'promo', 'correction'];
export const RETURN_REASON_CODES = ['damaged', 'wrong_item', 'changed_mind', 'defective', 'other'];
export const RETURN_DISPOSITIONS = ['restock', 'write_off', 'quarantine'];
export const ADJUST_REASON_CODES = ['damaged', 'theft', 'correction', 'scrap'];
export const ROLE_ACTIONS = {
  gm: ['scan', 'price', 'count_enter', 'count_approve', 'receive', 'checkout', 'return', 'po_create', 'po_approve', 'adjust', 'item_edit', 'labels', 'role_assign', 'reports'],
  assistant_gm: ['scan', 'price', 'count_enter', 'count_approve', 'receive', 'checkout', 'return', 'po_create', 'po_approve', 'adjust', 'item_edit', 'labels', 'reports'],
  dept_head: ['scan', 'price', 'count_enter', 'count_approve', 'receive', 'po_create', 'adjust', 'item_edit', 'labels', 'reports'],
  dept_employee: ['scan', 'price_down', 'count_enter', 'labels'],
  stocking: ['scan', 'receive', 'count_enter', 'labels'],
  cashier: ['scan', 'checkout', 'return', 'labels'],
};
export function roleCan(role, action) {
  return (ROLE_ACTIONS[role] || []).includes(action);
}
// Returns { ok } or { ok:false, code } — pure, so the guardrail is unit-tested without a DB.
export function priceChangeGuard(role, oldCents, newCents, { maxDownPct = 20 } = {}) {
  if (!PRICE_REASON_CODES.length) return { ok: false, code: 'no_reason_codes' };
  if (newCents === oldCents) return { ok: false, code: 'same_price' };
  if (roleCan(role, 'price')) return { ok: true };
  if (newCents < oldCents && roleCan(role, 'price_down')) {
    const downPct = oldCents > 0 ? ((oldCents - newCents) / oldCents) * 100 : 100;
    if (downPct <= maxDownPct) return { ok: true };
    return { ok: false, code: 'markdown_limit' };
  }
  return { ok: false, code: newCents > oldCents ? 'raise_forbidden' : 'price_forbidden' };
}
// Sell-through (§14/§40): of everything that was available to sell, how much sold.
export function sellThroughPct(unitsSold, onHand) {
  const avail = unitsSold + Math.max(0, onHand);
  if (avail <= 0) return null;
  return round2((unitsSold / avail) * 100);
}

// Minimal RFC-4180 row parser for the Shelf CSV import (§11): commas, double-quote
// quoting, CRLF. Lives here so it is unit-tested without a database.
export function parseCsv(text) {
  const rows = []; let row = []; let cell = ''; let quoted = false;
  const s = String(text ?? '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((x) => x.trim() !== '')) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x.trim() !== '')) rows.push(row);
  return rows;
}

// Whole-unit quantities only in Wave 1 (by-weight / fractional UOM is a later wave).
export function qtyInt(value, { min = 1, label = 'Quantity' } = {}) {
  const s = String(value ?? '').trim();
  if (!/^\d{1,9}$/.test(s)) fail(400, `${label} must be a whole number`);
  const n = Number(s);
  if (n < min) fail(400, `${label} must be at least ${min}`);
  return n;
}
