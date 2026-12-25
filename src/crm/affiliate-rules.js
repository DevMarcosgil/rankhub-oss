// GHL parity lane 12 (2026-10-19, migration 297), Affiliate Manager: the pure rules. Integer cents, half-up rounding, plain dates.
// No database, no clock unless a function takes a date. Errors are the same shape as store.js CrmError (crm, statusCode).
import crypto from 'node:crypto';

const fail = (status, message) => { const e = new Error(message); e.crm = true; e.statusCode = status; throw e; };
export const EVENTS = ['sale', 'lead'];
export const KINDS = ['percent', 'flat'];
export const CAMPAIGN_STATUSES = ['active', 'paused', 'archived'];
export const AFFILIATE_STATUSES = ['pending', 'active', 'blocked'];
export const COMMISSION_STATUSES = ['pending', 'approved', 'denied', 'paid'];
export const PAYOUT_METHODS = ['check', 'ach', 'cash', 'zelle', 'paypal', 'other']; // recorded by hand after paying outside RankHub
export const NET_TERMS = [0, 7, 15, 30, 45, 60, 90];

export const money = (c) => `$${(Number(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export function centsFrom(v, label = 'Amount') {
  const s = String(v ?? '').trim().replace(/^\$/, '');
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(s)) fail(400, `${label} is dollars like 25 or 25.50`);
  return Math.round(Number(s) * 100);
}
export function percentBp(v, label = 'Percent') {
  const s = String(v ?? '').trim();
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(s)) fail(400, `${label} is a percent like 10 or 12.5`);
  const bp = Math.round(Number(s) * 100);
  if (bp < 1 || bp > 10000) fail(400, `${label} must be above 0 and at most 100`);
  return bp;
}
const httpUrl = (v, label) => {
  const s = String(v ?? '').trim();
  if (!s) return '';
  try { const u = new URL(s); if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) throw new Error('x'); return u.href.slice(0, 500); } catch { return fail(400, `${label} must start with https:// or http://`); }
};
export const validUrl = httpUrl;

// Form input to stored columns. `str` is store.js str().
export function normalizeCampaign(input, { str }) {
  const name = str(input.name, { max: 120, min: 1, label: 'Name' });
  const event = EVENTS.includes(input.event) ? input.event : 'sale';
  const kind = KINDS.includes(input.commission_kind) ? input.commission_kind : 'percent';
  if (event === 'lead' && kind !== 'flat') fail(400, 'A lead has no sale amount to take a percent of: pay a flat amount per lead');
  const out = { name, event, commission_kind: kind, percent_bp: null, flat_cents: null, recurring: 0, cookie_days: 30, net_days: 30, landing_url: httpUrl(input.landing_url, 'Landing page address'), terms: str(input.terms, { max: 1000, label: 'Terms' }) };
  if (kind === 'percent') out.percent_bp = percentBp(input.percent, 'Commission percent');
  else {
    out.flat_cents = centsFrom(input.flat_amount, 'Commission amount');
    if (out.flat_cents < 1 || out.flat_cents > 10000000) fail(400, 'Commission amount is $0.01 to $100,000');
  }
  out.recurring = event === 'sale' && ['1', 'true', 'on', true, 1].includes(input.recurring) ? 1 : 0;
  const cookie = input.cookie_days === undefined || input.cookie_days === '' ? 30 : Number(input.cookie_days);
  if (!Number.isInteger(cookie) || cookie < 1 || cookie > 365) fail(400, 'The link stays valid for 1 to 365 days');
  out.cookie_days = cookie;
  const net = input.net_days === undefined || input.net_days === '' ? 30 : Number(input.net_days);
  if (!Number.isInteger(net) || net < 0 || net > 90) fail(400, 'Payout terms are 0 to 90 days after the commission is earned');
  out.net_days = net;
  return out;
}
// The commission for one sale or lead. Percent is half-up on the amount paid; flat is the flat amount (a lead or a sale).
export function commissionCents(c, baseCents) {
  if (c.commission_kind === 'flat') return Number(c.flat_cents) || 0;
  const base = BigInt(Math.max(0, Math.round(Number(baseCents) || 0)));
  const bp = BigInt(Number(c.percent_bp) || 0);
  return Number((base * bp * 2n + 10000n) / 20000n);
}
export const describe = (c) => `${c.commission_kind === 'flat' ? money(c.flat_cents) : `${(Number(c.percent_bp) / 100).toString()}%`} per ${c.event}${Number(c.recurring) ? ', on every payment' : ''}`;

// Net terms: the day a commission becomes payable, in days after it was earned (YYYY-MM-DD in, YYYY-MM-DD out).
export function dueOn(earned, netDays) {
  const d = new Date(`${String(earned).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) fail(400, 'Use a valid date');
  d.setUTCDate(d.getUTCDate() + Number(netDays || 0));
  return d.toISOString().slice(0, 10);
}
// Codes avoid look-alike characters (no 0 o 1 l i). rand is injectable for tests.
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
export function newCode(len = 8, rand = (n) => crypto.randomBytes(n)) {
  const bytes = rand(len);
  let s = '';
  for (let i = 0; i < len; i++) s += ALPHABET[bytes[i] % ALPHABET.length];
  return s;
}
export const LINK_CODE = /^[a-z0-9]{12}$/;
export const AFF_CODE = /^[a-z0-9]{4,20}$/;
// The tracked address. utm_source=affiliate and utm_medium=<link code> ride along to the landing page, where the lead form
// (which already reads the utm_* values) hands them back; utm_campaign carries the last day the link counts (affYYYYMMDD).
export function landingUrl(destination, code, clickedOn, cookieDays) {
  const u = new URL(destination);
  const exp = dueOn(clickedOn, cookieDays).replace(/-/g, '');
  u.searchParams.set('utm_source', 'affiliate');
  u.searchParams.set('utm_medium', code);
  u.searchParams.set('utm_campaign', `aff${exp}`);
  return u.href;
}
// Does a submission's utm_* name a link, and is the link's window still open on `today` (YYYY-MM-DD)?
export function referralFromUtm(at, today) {
  if (!at || at.utm_source !== 'affiliate' || !LINK_CODE.test(String(at.utm_medium || ''))) return null;
  const m = /^aff(\d{8})$/.exec(String(at.utm_campaign || ''));
  if (m) { const exp = `${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6, 8)}`; if (String(today).slice(0, 10) > exp) return { code: at.utm_medium, expired: true }; }
  return { code: at.utm_medium, expired: false };
}

// "Jane Q. Public" -> "Jane P." for a portal that shows an affiliate who they referred.
export function shortName(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'Someone';
  return parts.length === 1 ? parts[0] : `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.`;
}
// Commission status moves: pending -> approved | denied; approved -> denied | paid (by a payout only); denied -> pending (undo).
export const MOVES = { pending: ['approved', 'denied'], approved: ['denied', 'pending'], denied: ['pending', 'approved'], paid: [] };
export const canMove = (from, to) => (MOVES[from] || []).includes(to);

// ---------------------------------------------------------------- W8.5 (migrations 394-395), behind CRM_AFFILIATE_W85_ENABLED
// Limits and steps count calendar months from the customer's first commission. A per-affiliate rate replaces the campaign rate
// (and its step) for that affiliate; the month limit still applies. Level-up moves an affiliate once they have earned enough
// distinct customers in a campaign. Pure: no database, no clock (the caller passes months and counts).
export const MONTH_MAX = 120;
export const LEVEL_UP_MAX = 10000;
const optInt = (v, label, min, max) => {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const n = Number(String(v).trim());
  if (!Number.isInteger(n) || n < min || n > max) fail(400, `${label} is a whole number from ${min} to ${max}`);
  return n;
};
// Validates the W8.5 campaign fields. `v` is normalizeCampaign's output (event, recurring, commission_kind are final).
export function normalizeLimits(input, v) {
  const out = { max_months: optInt(input.max_months, 'Stop paying after (months)', 1, MONTH_MAX), step_after_months: optInt(input.step_after_months, 'Change the rate after (months)', 1, MONTH_MAX), step_percent_bp: null, level_up_after_sales: optInt(input.level_up_after_sales, 'Move up after (customers)', 1, LEVEL_UP_MAX) };
  const recurringSale = v.event === 'sale' && Number(v.recurring) === 1;
  if ((out.max_months !== null || out.step_after_months !== null || (input.step_percent !== undefined && String(input.step_percent).trim() !== '')) && !recurringSale) fail(400, 'Month limits and rate changes apply to a sale campaign that pays on every payment');
  if (input.step_percent !== undefined && String(input.step_percent).trim() !== '') {
    if (v.commission_kind !== 'percent') fail(400, 'A rate change is for a percent commission');
    if (out.step_after_months === null) fail(400, 'Set the month the rate changes after');
    out.step_percent_bp = percentBp(input.step_percent, 'Rate after the change');
  } else if (out.step_after_months !== null) fail(400, 'Set the new rate after the change');
  if (out.max_months !== null && out.step_after_months !== null && out.step_after_months >= out.max_months) fail(400, 'The rate change must come before the month limit');
  if (out.level_up_after_sales === null && input.level_up_campaign_id && String(input.level_up_campaign_id).trim() !== '') fail(400, 'Set how many customers move an affiliate up');
  return out;
}
// Whole calendar months from `from` to `now` (a full month counts once its day has come round).
export function monthsBetween(from, now) {
  const a = new Date(from); const b = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) return 0;
  let m = (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth());
  if (b.getUTCDate() < a.getUTCDate()) m -= 1;
  return Math.max(0, m);
}
// The campaign has run out for this customer: a recurring campaign with a month limit, past the last month. monthsIn is 0-based.
export const overLimit = (c, monthsIn) => Number(c.recurring) === 1 && c.max_months !== null && c.max_months !== undefined && monthsIn >= Number(c.max_months);
// The rule that pays this commission: the affiliate's own rate if set, else the campaign's rate, stepped after N months.
export function rateFor(c, enrollment, monthsIn) {
  if (enrollment?.rate_kind === 'flat') return { ...c, commission_kind: 'flat', flat_cents: Number(enrollment.rate_flat_cents) || 0, percent_bp: null };
  if (enrollment?.rate_kind === 'percent') return { ...c, commission_kind: 'percent', percent_bp: Number(enrollment.rate_percent_bp) || 0, flat_cents: null };
  if (c.commission_kind === 'percent' && Number(c.recurring) === 1 && c.step_percent_bp && c.step_after_months !== null && c.step_after_months !== undefined && monthsIn >= Number(c.step_after_months)) return { ...c, percent_bp: Number(c.step_percent_bp) };
  return c;
}
// The per-affiliate rate from the form: '' clears it. A lead pays a flat amount only.
export function overrideFor(c, input) {
  const kind = String(input.rate_kind || '');
  if (kind === '') return { rate_kind: null, rate_percent_bp: null, rate_flat_cents: null };
  if (kind === 'percent') { if (c.event === 'lead') fail(400, 'A lead pays a flat amount'); return { rate_kind: 'percent', rate_percent_bp: percentBp(input.percent, 'Commission percent'), rate_flat_cents: null }; }
  if (kind === 'flat') {
    const cents = centsFrom(input.flat_amount, 'Commission amount');
    if (cents < 1 || cents > 10000000) fail(400, 'Commission amount is $0.01 to $100,000');
    return { rate_kind: 'flat', rate_percent_bp: null, rate_flat_cents: cents };
  }
  return fail(400, 'Rate is the campaign rate (blank), a percent or a flat amount');
}
// Payout methods a project allows ('' = all), and the note rule. settings = a crm_aff_settings row or null.
export function parseMethods(v) {
  const list = (Array.isArray(v) ? v : String(v ?? '').split(',')).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  const bad = list.filter((x) => !PAYOUT_METHODS.includes(x));
  if (bad.length) fail(400, `Unknown payout method: ${bad.join(', ')}`);
  return [...new Set(list)].join(',');
}
export const methodAllowed = (settings, method) => !settings?.payout_methods || settings.payout_methods.split(',').includes(method);

// ---------------------------------------------------------------- Batch P (D-A5-070/071/073, D-A5-077), behind their own flags
// Per-product rates: a rate row names a product, or one price of a product. The rate that pays a line is, in order: the
// enrollment's own product override, the campaign's product rate, then the caller's rule (the enrollment rate or the
// campaign rate, from rateFor). A price-specific row beats a product-wide row. Percent is half-up on the line total;
// a flat rate pays per unit sold (quantity_milli is thousandths of a unit).
export function pickRate(rows, line) {
  const list = Array.isArray(rows) ? rows : [];
  const byPrice = list.find((r) => r.price_id != null && Number(r.price_id) === Number(line.price_id) && Number(r.product_id) === Number(line.product_id));
  if (byPrice) return byPrice;
  return list.find((r) => r.price_id == null && r.product_id != null && Number(r.product_id) === Number(line.product_id)) || null;
}
export const asRule = (r) => (r ? { commission_kind: r.rate_kind === 'flat' ? 'flat' : 'percent', percent_bp: r.percent_bp == null ? null : Number(r.percent_bp), flat_cents: r.flat_cents == null ? null : Number(r.flat_cents) } : null);
export function lineCommission(rule, line) {
  if (!rule) return 0;
  if (rule.commission_kind === 'flat') {
    const qty = Number(line.quantity_milli || 1000) / 1000;
    return Math.round((Number(rule.flat_cents) || 0) * qty);
  }
  return commissionCents(rule, Number(line.line_total_cents) || 0);
}
// The commission for one invoice: every line at its own rate, summed. `fallback(line)` gives the rule for a line with no
// product rate (usually rateFor's result). Part payment pro-rates: paid/total of the invoice, applied once at the end.
export function commissionForLines(lines, { productRates = [], overrides = [], fallback } = {}) {
  let total = 0;
  for (const line of Array.isArray(lines) ? lines : []) {
    const rule = asRule(pickRate(overrides, line)) || asRule(pickRate(productRates, line)) || (fallback ? fallback(line) : null);
    total += lineCommission(rule, line);
  }
  return total;
}
export const prorate = (amount, paidCents, totalCents) => {
  const t = Number(totalCents) || 0; const p = Number(paidCents) || 0;
  if (t <= 0 || p <= 0) return 0;
  if (p >= t) return Math.round(Number(amount) || 0);
  return Math.floor(((Number(amount) || 0) * p) / t);
};
// The second tier (D-A5-071): the parent earns this percent OF the sub-affiliate's commission, half-up.
export const tierCents = (tierBp, commission) => {
  const bp = Number(tierBp) || 0; const base = Math.max(0, Math.round(Number(commission) || 0));
  if (bp <= 0 || base <= 0) return 0;
  return Number((BigInt(base) * BigInt(bp) * 2n + 10000n) / 20000n);
};
// D-A5-077: the script a campaign offers an outside website. It reads the referral code from the address (?ref= or the
// utm_medium the tracked link adds), keeps it in a first-party cookie for the campaign's cookie days, and posts a lead
// (an email, and a name when the page has one) to the public endpoint when a form marked data-rh-affiliate is sent, or
// when the page calls RankHubAffiliate.capture(email, name). Plain text out; the caller serves it as JavaScript.
export function outsideSiteScript({ appUrl, campaignId, cookieDays }) {
  const base = String(appUrl || '').replace(/\/$/, '');
  const days = Math.min(365, Math.max(1, Number(cookieDays) || 30));
  return `/* RankHub affiliate capture for campaign ${Number(campaignId) || 0}. The referral code stays in a first-party cookie. */
(function () {
  var CAMPAIGN = ${Number(campaignId) || 0}, DAYS = ${days}, KEY = 'rh_aff_' + CAMPAIGN, ENDPOINT = '${base}/affiliate/lead';
  function read(name) { var m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)')); return m ? decodeURIComponent(m[1]) : ''; }
  function code() {
    var q = new URLSearchParams(location.search);
    return q.get('ref') || q.get('utm_medium') || read(KEY) || '';
  }
  var found = code();
  if (found) document.cookie = KEY + '=' + encodeURIComponent(found) + '; max-age=' + DAYS * 86400 + '; path=/; SameSite=Lax';
  function capture(email, name) {
    var c = code(); if (!c || !email) return;
    fetch(ENDPOINT, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=UTF-8' }, body: JSON.stringify({ campaign_id: CAMPAIGN, code: c, email: email, name: name || '' }), keepalive: true }).catch(function () {});
  }
  window.RankHubAffiliate = { capture: capture };
  document.addEventListener('submit', function (ev) {
    var f = ev.target; if (!f || !f.hasAttribute || !f.hasAttribute('data-rh-affiliate')) return;
    var em = f.querySelector('input[type=email], input[name*=email i]');
    var nm = f.querySelector('input[name*=name i]');
    if (em && em.value) capture(em.value, nm ? nm.value : '');
  }, true);
})();
`;
}
