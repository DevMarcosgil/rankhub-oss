// src/field/sub-bids-core.js — pure helpers for sub bidding (migration 246). No database, no imports from the app:
// token hashing, money parsing (integer cents), distance, the compliance badge and the bid-leveling math.
// The DB layer is src/field/sub-bids.js.
import crypto from 'node:crypto';
import { hashToken } from '../util/token-hash.js';

export const TOKEN_RE = /^[a-f0-9]{32}$/;
export const newBidToken = () => crypto.randomBytes(16).toString('hex');
// Only this hash is stored (field_scope_invites.token_hash). A leaked database does not leak working links.
export const hashBidToken = hashToken; // the shared helper (src/util/token-hash.js)
// A request URL with the token masked, for the Job Log or any log line.
export const redactBidPath = (p) => String(p ?? '').replace(/(\/share\/bid\/)[^/?#]+/g, '$1[redacted]');

// '1,250.5' | '$1250' | '1250.50' -> 125050 cents. Text only: never goes through a float. signed allows '-300.00' (an alternate deduct).
// Returns null for anything that is not a plain amount.
export function centsOf(v, { signed = false, max = 100000000000 } = {}) {
  if (typeof v === 'number') { if (!Number.isFinite(v)) return null; v = String(v); }
  const s = String(v ?? '').trim().replace(/^\$/, '').replace(/,/g, '').replace(/^(-)\s*\$/, '$1');
  const m = /^(-?)(\d{1,12})(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) return null;
  if (m[1] && !signed) return null;
  const cents = Number(m[2]) * 100 + Number((m[3] || '').padEnd(2, '0') || 0);
  if (!Number.isSafeInteger(cents) || cents > max) return null;
  return m[1] ? -cents : cents;
}
export function moneyText(cents) {
  const c = Number(cents) || 0; const a = Math.abs(c);
  return `${c < 0 ? '-' : ''}$${Math.floor(a / 100).toLocaleString('en-US')}.${String(a % 100).padStart(2, '0')}`;
}

export function haversineMiles(a, b) {
  const nums = [a?.lat, a?.lng, b?.lat, b?.lng];
  if (nums.some((x) => x == null || x === '' || !Number.isFinite(Number(x)))) return null;
  const [la1, lo1, la2, lo2] = nums.map(Number); const rad = (d) => (d * Math.PI) / 180; const R = 3958.7613;
  const h = Math.sin(rad(la2 - la1) / 2) ** 2 + Math.cos(rad(la1)) * Math.cos(rad(la2)) * Math.sin(rad(lo2 - lo1) / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(h)) * 10) / 10;
}

// 'Roofing, Gutters ,roofing' -> ['gutters','roofing'] (lower case, unique, sorted, at most 12).
export function tradesOf(v) {
  const list = (Array.isArray(v) ? v : String(v ?? '').split(/[,;\n]/)).map((t) => String(t).trim().toLowerCase().replace(/\s+/g, ' ')).filter(Boolean);
  return [...new Set(list)].sort().slice(0, 12);
}
export const tradeMatches = (subTrades, trade) => { const t = String(trade ?? '').trim().toLowerCase(); return !t || tradesOf(subTrades).includes(t); };

const day = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : '');
const plusDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
export const EXPIRY_WARN_DAYS = 30;
// The compliance badge for one sub, from the linked Books vendor (insurance certificate, license, W-9).
// ok = the sub may be awarded without an override: a linked vendor, a certificate that has not expired, a W-9 on file, no expired license.
// level: 'ok' | 'warn' (expiring within 30 days) | 'bad' | 'unknown' (no vendor linked).
export function complianceOf(vendor, today) {
  if (!vendor) return { ok: false, level: 'unknown', flags: [{ key: 'unlinked', label: 'No vendor record linked: insurance and W-9 unknown' }], coi_expires_on: '', license_expires_on: '', w9_on_file: false };
  const flags = []; let level = 'ok';
  const soon = plusDays(today, EXPIRY_WARN_DAYS);
  const coi = day(vendor.coi_expires_on); const lic = day(vendor.license_expires_on);
  const bad = (key, label) => { flags.push({ key, label }); level = 'bad'; };
  if (!coi) bad('coi_missing', 'Insurance certificate: no expiry on file');
  else if (coi < today) bad('coi_expired', `Insurance certificate expired ${coi}`);
  else if (coi <= soon) { flags.push({ key: 'coi_expiring', label: `Insurance certificate expires ${coi}` }); if (level === 'ok') level = 'warn'; }
  if (!vendor.w9_on_file) bad('w9_missing', 'W-9 not on file');
  if (lic && lic < today) bad('license_expired', `License expired ${lic}`);
  else if (lic && lic <= soon) { flags.push({ key: 'license_expiring', label: `License expires ${lic}` }); if (level === 'ok') level = 'warn'; }
  return { ok: level !== 'bad', level, flags, coi_expires_on: coi, license_expires_on: lic, w9_on_file: !!vendor.w9_on_file };
}

// Side-by-side leveling.
//   items: [{ id, kind: 'base' | 'alternate', label }]
//   bids:  [{ id, sub, base_bid_cents, lead_time_days, submitted_at, compliance: { ok }, lines: [{ item_id, included, price_cents }] }]
// A base item a bid does not include (or does not mention) is a scope GAP; the bid price is never adjusted for it (no invented numbers).
// Alternates are listed per bid with the signed add/deduct the sub offered; they never change the base bid.
// lowest = the lowest base bid among compliant bids with no gaps; if no compliant bid covers the whole scope, the lowest compliant
// bid (has_gaps true); if none is compliant, null. lowest_overall is the cheapest bid whatever its compliance, for context.
export function levelBids(items, bids) {
  const base = items.filter((i) => i.kind !== 'alternate'); const alts = items.filter((i) => i.kind === 'alternate');
  const rows = bids.map((b) => {
    const byItem = new Map((b.lines || []).map((l) => [Number(l.item_id), l]));
    const cells = items.map((it) => {
      const l = byItem.get(Number(it.id));
      if (it.kind === 'alternate') return { item_id: it.id, kind: 'alternate', offered: !!(l && Number(l.included)), price_cents: l && Number(l.included) ? Number(l.price_cents) || 0 : null };
      return { item_id: it.id, kind: 'base', included: !!(l && Number(l.included)) };
    });
    const gaps = cells.filter((c) => c.kind === 'base' && !c.included).map((c) => c.item_id);
    return { bid_id: b.id, sub: b.sub, base_bid_cents: Number(b.base_bid_cents) || 0, lead_time_days: b.lead_time_days ?? null, submitted_at: b.submitted_at ?? null, status: b.status ?? 'submitted',
      compliant: !!b.compliance?.ok, compliance: b.compliance ?? null, cells, gaps, complete: gaps.length === 0 };
  });
  const cheapest = (list) => list.reduce((best, r) => (!best || r.base_bid_cents < best.base_bid_cents || (r.base_bid_cents === best.base_bid_cents && String(r.submitted_at) < String(best.submitted_at)) ? r : best), null);
  const compliant = rows.filter((r) => r.compliant);
  const full = compliant.filter((r) => r.complete);
  const lowest = cheapest(full.length ? full : compliant);
  const overall = cheapest(rows);
  for (const r of rows) {
    r.is_lowest = !!lowest && r.bid_id === lowest.bid_id;
    r.over_lowest_cents = lowest ? r.base_bid_cents - lowest.base_bid_cents : null;
  }
  return { base_items: base, alternate_items: alts, rows, lowest_bid_id: lowest ? lowest.bid_id : null, lowest_has_gaps: lowest ? !lowest.complete : false, lowest_overall_bid_id: overall ? overall.bid_id : null };
}

// Invite email text. The link is built by the caller; nothing here sends.
export function inviteEmail({ business, sub, pkg, link }) {
  const hello = `Hello ${String(sub?.name || '').split(/\s+/)[0] || 'there'},`;
  const due = pkg.due_at ? ` Bids are due ${String(pkg.due_at instanceof Date ? pkg.due_at.toISOString() : pkg.due_at).slice(0, 10)}.` : '';
  return { subject: `Invitation to bid: ${pkg.title}${business ? ` (${business})` : ''}`, text: `${hello}\n\n${business || 'We'} would like a bid from you on "${pkg.title}"${pkg.trade ? ` (${pkg.trade})` : ''}.${due}\n\nOpen the scope, say whether you will bid, and send your price here (no login needed):\n${link}\n\nThank you,\n${business || 'Our team'}` };
}
