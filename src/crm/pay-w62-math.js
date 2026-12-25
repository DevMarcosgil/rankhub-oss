// W6.2 pure rules (no database, no network): product margin, order cost, how much of a bill a gift card covers, and the bulk-action
// vocabulary. Integer cents and BigInt everywhere, half-up rounding like the invoice engine.
const big = (v) => BigInt(v ?? 0);
const roundDiv = (n, d) => (n * 2n + d) / (2n * d);

// D-A6-036. Margin of a sale price over its cost: { margin_cents, margin_bp } (basis points of the price, half-up), or null when the
// cost is not entered or the price is zero (a margin of nothing over nothing is not a number).
export function marginOf(priceCents, costCents) {
  if (costCents == null || costCents === '' || priceCents == null || priceCents === '') return null;
  const p = big(priceCents); const c = big(costCents);
  if (p <= 0n || c < 0n) return null;
  const m = p - c;
  const bp = m >= 0n ? roundDiv(m * 10000n, p) : -roundDiv(-m * 10000n, p);
  return { margin_cents: m, margin_bp: bp };
}
export const percentText = (bp) => {
  const n = Number(bp); const sign = n < 0 ? '-' : '';
  const a = Math.abs(n);
  return `${sign}${Math.trunc(a / 100)}.${String(a % 100).padStart(2, '0')}%`;
};
// Cost of an order from its item lines: each line is { quantity_milli, unit_cost_cents|null, kind }. Shipping and fee lines are not goods
// and carry no cost. When any item line has no cost entered the total is unknown (null): a partial cost would look like a better margin.
export function orderCost(lines) {
  let sum = 0n; let items = 0;
  for (const l of lines) {
    if (l.kind && l.kind !== 'item') continue;
    items++;
    if (l.unit_cost_cents == null || l.unit_cost_cents === '') return null;
    sum += roundDiv(big(l.quantity_milli) * big(l.unit_cost_cents), 1000n);
  }
  return items ? sum : null;
}

// D-A6-039. A gift card pays `apply` of a bill of `due`. The processor will not take less than `minOnline`, so when a gift card would
// leave a few cents (more than zero, less than the minimum) it pays less and the processor takes the minimum. Never more than the
// card's balance, never more than the bill. All BigInt cents.
export function giftSplit({ balance, due, minOnline = 50n }) {
  const bal = big(balance); const owed = big(due); const min = big(minOnline);
  if (bal <= 0n || owed <= 0n) return { apply: 0n, rest: owed < 0n ? 0n : owed };
  let apply = bal < owed ? bal : owed;
  let rest = owed - apply;
  if (rest > 0n && rest < min) { apply = owed - min; if (apply < 0n) apply = 0n; rest = owed - apply; }
  return { apply, rest };
}

// D-A6-037. The bulk actions on the product list.
export const BULK_ACTIONS = ['archive', 'restore', 'delete', 'taxable', 'not_taxable', 'collection'];
export const BULK_MAX = 200;
// Ids as an array of positive integers: accepts an array, a comma list or one id. At most BULK_MAX, no repeats. Returns null when empty.
export function bulkIds(v) {
  const list = Array.isArray(v) ? v : String(v ?? '').split(/[\s,]+/);
  const out = [];
  for (const x of list) {
    const s = String(x).trim(); if (!s) continue;
    if (!/^[1-9]\d{0,14}$/.test(s)) return null;
    if (!out.includes(s)) out.push(s);
  }
  if (!out.length || out.length > BULK_MAX) return null;
  return out;
}
