// Pure money rules for coupons, gift cards and recurring schedules (GHL parity lane 6, migrations 272-273).
// No imports, no database: everything is integer cents (BigInt) and plain dates, so the rules are unit-testable alone.
// Errors carry the same shape as src/crm/store.js CrmError (crm=true, statusCode) so the Payments page shows them.
export class PayRuleError extends Error {
  constructor(statusCode, message) { super(message); this.statusCode = statusCode; this.crm = true; }
}
const fail = (status, message) => { throw new PayRuleError(status, message); };
const big = (v) => BigInt(v ?? 0);
const roundDiv = (n, d) => (n * 2n + d) / (2n * d); // half up, n >= 0
export const money = (c) => `$${(Number(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export const COUPON_KINDS = ['percent', 'fixed'];
export const PRICE_KINDS = ['one_time', 'recurring'];
export const INTERVAL_UNITS = ['week', 'month', 'year'];
export const SCHEDULE_UNITS = ['week', 'month'];

// "12.5" -> 1250 basis points. Up to two decimals, 0.01% to 100%.
export function percentBp(v, label = 'Percent') {
  const s = String(v ?? '').trim();
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(s)) fail(400, `${label} is a percent like 10 or 12.5`);
  const bp = Math.round(Number(s) * 100);
  if (bp < 1 || bp > 10000) fail(400, `${label} must be above 0 and at most 100`);
  return bp;
}

// Normalized coupon code: upper case letters, digits, dash and underscore, 3 to 32 characters.
export function couponCode(v) {
  const s = String(v ?? '').trim().toUpperCase().replace(/\s+/g, '');
  if (!/^[A-Z0-9][A-Z0-9_-]{2,31}$/.test(s)) fail(400, 'Coupon code is 3 to 32 letters, digits, dashes or underscores');
  return s;
}

// The discount a coupon takes off a document. `lines` carry line_total_cents and product_id. A coupon limited to
// products discounts only those lines. A percent coupon is half-up rounded on the eligible total; a fixed coupon never
// takes more than the eligible total. `room` is what the manual discount left of the subtotal: the coupon never pushes
// the document's discount past its subtotal. Returns BigInt cents.
export function couponDiscount(coupon, lines, room) {
  if (!coupon || !coupon.kind) return 0n;
  const only = Array.isArray(coupon.product_ids) && coupon.product_ids.length ? new Set(coupon.product_ids.map(String)) : null;
  // W6.2 GHL-160: a coupon can also name catalog prices (variants). With either list set, a line counts when its product OR its price is named.
  const onlyPrices = Array.isArray(coupon.price_ids) && coupon.price_ids.length ? new Set(coupon.price_ids.map(String)) : null;
  let eligible = 0n;
  for (const l of lines) {
    if (only || onlyPrices) {
      const byProduct = !!only && l.product_id != null && only.has(String(l.product_id));
      const byPrice = !!onlyPrices && l.price_id != null && onlyPrices.has(String(l.price_id));
      if (!byProduct && !byPrice) continue;
    }
    eligible += big(l.line_total_cents);
  }
  let raw = 0n;
  if (coupon.kind === 'percent') raw = roundDiv(eligible * big(coupon.percent_bp), 10000n);
  else if (coupon.kind === 'fixed') raw = big(coupon.amount_cents) < eligible ? big(coupon.amount_cents) : eligible;
  const cap = big(room) < 0n ? 0n : big(room);
  return raw < cap ? raw : cap;
}

const day = (v) => (v == null || v === '' ? null : String(v instanceof Date ? v.toISOString() : v).slice(0, 10));

// Whether a coupon can be applied now. Returns null when it can, otherwise the reason (a sentence for the page).
// `redeemed` = active redemptions of this coupon on other documents, `redeemedByContact` = the same for this customer.
export function couponProblem(c, { today, redeemed = 0, redeemedByContact = 0 }) {
  if (!c || c.archived_at) return 'That coupon is not available';
  if (day(c.starts_on) && today < day(c.starts_on)) return `This coupon starts on ${day(c.starts_on)}`;
  if (day(c.ends_on) && today > day(c.ends_on)) return `This coupon expired on ${day(c.ends_on)}`; // ends_on is inclusive
  if (c.max_redemptions != null && Number(redeemed) >= Number(c.max_redemptions)) return 'This coupon has reached its use limit';
  if (Number(c.once_per_customer) && Number(redeemedByContact) >= 1) return 'This customer already used this coupon';
  return null;
}

// Gift card redemption against an invoice. The card, the invoice balance and the amount must all agree; the card can
// never go below zero and the invoice never past paid. Returns the new card balance.
export function redeemMath(card, amount, invoiceBalance, today) {
  const a = big(amount);
  if (a <= 0n) fail(400, 'Amount must be more than zero');
  if (card.status !== 'active') fail(409, `This gift card is ${card.status}`);
  const exp = day(card.expires_on);
  if (exp && today > exp) fail(409, `This gift card expired on ${exp}`);
  const bal = big(card.balance_cents);
  if (a > bal) fail(400, `Amount is more than the ${money(bal)} left on the gift card`);
  if (a > big(invoiceBalance)) fail(400, `Amount is more than the invoice balance of ${money(invoiceBalance)}`);
  return { balance_cents: bal - a, spent: a };
}

// Gift card code: 12 characters from an alphabet with no 0/O/1/I/L, shown as XXXX-XXXX-XXXX. `bytes` are 12 random bytes.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export function giftCode(bytes) {
  let s = '';
  for (let i = 0; i < 12; i++) s += ALPHABET[bytes[i] % ALPHABET.length];
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
}
export function normalizeGiftCode(v) {
  const s = String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (s.length !== 12) fail(400, 'A gift card code has 12 letters and digits, like ABCD-EFGH-JKMN');
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
}

// Calendar math on YYYY-MM-DD strings, UTC, so no time zone can shift a day. A month step that lands past the end of a
// shorter month clamps to its last day (Jan 31 + 1 month = Feb 28); callers pass the schedule's anchor day so the
// clamp never drifts the later runs (Jan 31, Feb 28, Mar 31).
export function validDate(v) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(v)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === String(v);
}
export function addInterval(date, unit, count, anchorDay = null) {
  if (!validDate(date)) fail(400, 'Date must be a valid day');
  const n = Number(count);
  if (!Number.isInteger(n) || n < 1 || n > 520) fail(400, 'Every N must be a whole number from 1 to 520');
  const [y, m, d] = date.split('-').map(Number);
  if (unit === 'week') return new Date(Date.UTC(y, m - 1, d + 7 * n)).toISOString().slice(0, 10);
  if (unit === 'month') {
    const total = (m - 1) + n;
    const ty = y + Math.floor(total / 12); const tm = total % 12;
    const last = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
    return new Date(Date.UTC(ty, tm, Math.min(anchorDay || d, last))).toISOString().slice(0, 10);
  }
  return fail(400, 'Choose weeks or months');
}
