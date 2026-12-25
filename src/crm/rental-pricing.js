// W3.2 rentals (GHL parity): pure rules for rental categories, stacking price rules (season, weekday, length of stay, party size), refundable
// deposit and tax, blocked dates, the guest's self-service cancellation window and the booking messages. No database, no clock unless passed in.
// Every price is the owner's own number in integer cents; nothing is estimated. Tax is the owner's own rate (basis points), never an outside tax service.
// Used by src/crm/rentals.js, src/crm/rental-notify.js and src/routes/rentals.js.
import crypto from 'node:crypto';
import { RuleError, centsFrom, rentalQuote, parseJsonList, validDay, nightsBetween } from './service-rules.js';
import { config } from '../config.js';

const bad = (message, status = 400) => { throw new RuleError(status, message); };
const D = (s) => Date.parse(`${s}T12:00:00Z`);
const MAX_CENTS = 1000000000;
const whole = (v, lo, hi, label) => { const n = Number(v); if (v === '' || v == null || !Number.isInteger(n) || n < lo || n > hi) bad(`${label} must be a whole number from ${lo} to ${hi}`); return n; };
const clean = (v, max, label, min = 0) => {
  if (v != null && typeof v !== 'string' && typeof v !== 'number') bad(`${label} must be text`);
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  if (s.length < min) bad(`${label} is required`);
  if (s.length > max) bad(`${label} is too long`);
  return s;
};

// ---------- categories (S-355) ----------
export const cleanCategoryName = (v) => clean(v, 80, 'Category name', 1);

// ---------- tax and deposit (D-A2-095) ----------
// "7.25" or "7.25%" -> 725 basis points. Empty = no tax.
export function bpsFrom(v, label = 'Tax rate') {
  if (v === undefined || v === null || v === '') return 0;
  const raw = String(v).trim().replace(/%$/, '');
  if (!/^[-+]?\d+(\.\d{1,2})?$/.test(raw)) bad(`${label} must be a percent like 7 or 7.25`);
  const n = Math.round(Number(raw) * 100);
  return n;
}
export function cleanTax(v) { const n = bpsFrom(v); if (n < 0 || n > 3000) bad('Tax rate must be 0% to 30%'); return n; }
export function cleanDeposit(input) {
  if (input.deposit_cents !== undefined && input.deposit_cents !== '') return whole(input.deposit_cents, 0, MAX_CENTS, 'Security deposit');
  if (input.deposit !== undefined) return centsFrom(input.deposit, 'Security deposit') ?? 0;
  return undefined;
}
export const bpsText = (bps) => `${(Number(bps) / 100).toFixed(2).replace(/\.?0+$/, '')}%`;

// ---------- price rules (D-A2-093) ----------
// Per night: season (a date range, each year or exact dates) and weekday. On the whole stay: length of stay and party size.
// mode "percent": value_bps (+15% = 1500, -10% = -1000). mode "fixed": value_cents (season / weekday: that night costs this amount;
// party size: this amount more per night; length of stay is always a percent).
// Batch R2 D-A2-093: 'hour' rules price the hours of an hourly booking (a from/to hour band; a band that wraps past midnight is fine).
export const RULE_TYPES = ['season', 'weekday', 'duration', 'quantity', 'hour'];
export const rateUnitsOn = () => config.crm?.rentalRateUnits === true;
const MD = /^\d{2}-\d{2}$/;
function monthDay(v, label) {
  const s = String(v ?? '').trim();
  if (MD.test(s)) { const t = Date.parse(`2024-${s}T12:00:00Z`); if (!Number.isFinite(t) || new Date(t).toISOString().slice(5, 10) !== s) bad(`${label} must be a real date`); return s; }
  return validDay(s, label);
}
export function cleanRule(r) {
  const type = String(r?.type ?? '');
  if (!RULE_TYPES.includes(type)) bad('A price rule is a season, weekday, length of stay or party size');
  const mode = type === 'duration' ? 'percent' : String(r.mode ?? 'percent');
  if (!['percent', 'fixed'].includes(mode)) bad('A price rule adjusts by a percent or a fixed amount');
  const out = { type, mode, name: clean(r.name, 60, 'Rule name') };
  if (mode === 'percent') {
    if ((r.percent === undefined || r.percent === '') && (r.value_bps === undefined || r.value_bps === '')) bad('Enter the percent (for example 15 for 15% more, -10 for 10% off)');
    out.value_bps = r.value_bps !== undefined && r.value_bps !== '' ? whole(r.value_bps, -9500, 100000, 'Percent') : bpsFrom(r.percent, 'Percent');
    if (out.value_bps < -9500 || out.value_bps > 100000) bad('The percent must be between -95 and 1000');
  } else {
    out.value_cents = r.value_cents !== undefined && r.value_cents !== '' ? whole(r.value_cents, 0, MAX_CENTS, 'Amount') : centsFrom(r.amount, 'Amount');
    if (out.value_cents == null) bad('Enter the amount');
  }
  if (type === 'season') {
    out.from = monthDay(r.from, 'Season start'); out.to = monthDay(r.to, 'Season end');
    if (MD.test(out.from) !== MD.test(out.to)) bad('Use month-day dates for both ends of a season (06-01) or full dates for both (2026-06-01)');
    if (!MD.test(out.from) && out.to < out.from) bad('A season must end on or after the day it starts');
  } else if (type === 'weekday') {
    const days = [...new Set((Array.isArray(r.days) ? r.days : String(r.days ?? '').split(',')).map((x) => String(x).trim()).filter((x) => x !== '').map((x) => whole(x, 0, 6, 'Day')))].sort();
    if (!days.length) bad('Choose the days of the week this rule covers');
    out.days = days;
  } else if (type === 'duration') {
    out.min_nights = whole(r.min_nights, 2, 365, 'Nights');
  } else if (type === 'hour') {
    if (!rateUnitsOn()) bad('Hour rules are switched off on this server');
    out.from_hour = whole(r.from_hour, 0, 23, 'From hour'); out.to_hour = whole(r.to_hour, 0, 23, 'To hour');
  } else {
    out.min_guests = whole(r.min_guests, 2, 100, 'Guests');
  }
  return out;
}
// A JSON list, or one rule a line: season | name | 06-01 | 08-31 | percent | 20   weekday | name | 5,6 | percent | 15
// duration | name | 7 | -10   quantity | name | 6 | fixed | 25.00
export function cleanPriceRules(v) {
  let list = v;
  if (typeof list === 'string') {
    const t = list.trim();
    if (!t) list = [];
    else if (t.startsWith('[')) { try { list = JSON.parse(t); } catch { bad('Price rules are not valid'); } } else {
      list = t.split(/\r?\n/).filter((l) => l.trim()).map((l) => {
        const p = l.split('|').map((x) => x.trim()); const type = p[0];
        const val = (mode, x) => (mode === 'fixed' ? { amount: x } : { percent: x });
        if (type === 'season') return { type, name: p[1], from: p[2], to: p[3], mode: p[4] || 'percent', ...val(p[4] || 'percent', p[5]) };
        if (type === 'weekday') return { type, name: p[1], days: p[2], mode: p[3] || 'percent', ...val(p[3] || 'percent', p[4]) };
        if (type === 'duration') return { type, name: p[1], min_nights: p[2], percent: p[3] };
        if (type === 'quantity') return { type, name: p[1], min_guests: p[2], mode: p[3] || 'percent', ...val(p[3] || 'percent', p[4]) };
        if (type === 'hour') return { type, name: p[1], from_hour: p[2], to_hour: p[3], mode: p[4] || 'percent', ...val(p[4] || 'percent', p[5]) };
        return { type };
      });
    }
  }
  if (!Array.isArray(list)) bad('Price rules are not valid');
  if (list.length > 20) bad('Use up to 20 price rules');
  return list.map(cleanRule);
}
export function rulesText(rules) {
  return (rules || []).map((r) => {
    const v = r.mode === 'fixed' ? (Number(r.value_cents) / 100).toFixed(2) : String(Number(r.value_bps) / 100);
    if (r.type === 'season') return `season | ${r.name} | ${r.from} | ${r.to} | ${r.mode} | ${v}`;
    if (r.type === 'weekday') return `weekday | ${r.name} | ${r.days.join(',')} | ${r.mode} | ${v}`;
    if (r.type === 'duration') return `duration | ${r.name} | ${r.min_nights} | ${v}`;
    if (r.type === 'hour') return `hour | ${r.name} | ${r.from_hour} | ${r.to_hour} | ${r.mode} | ${v}`;
    return `quantity | ${r.name} | ${r.min_guests} | ${r.mode} | ${v}`;
  }).join('\n');
}
const inSeason = (r, date) => {
  if (MD.test(r.from)) { const md = date.slice(5, 10); return r.from <= r.to ? md >= r.from && md <= r.to : md >= r.from || md <= r.to; }
  return date >= r.from && date <= r.to;
};
const addDay = (s, n) => new Date(D(s) + n * 86400000).toISOString().slice(0, 10);
// The nightly rate of one night after the season and weekday rules, in the order the owner listed them: a fixed rule sets the rate, a percent rule scales it.
export function nightRate(listing, rules, date) {
  let cents = Number(listing.nightly_cents);
  const weekday = new Date(D(date)).getUTCDay();
  for (const r of rules) {
    if (r.type === 'season' && !inSeason(r, date)) continue;
    if (r.type === 'weekday' && !r.days.includes(weekday)) continue;
    if (r.type !== 'season' && r.type !== 'weekday') continue;
    cents = r.mode === 'fixed' ? Number(r.value_cents) : Math.round(cents * (10000 + Number(r.value_bps)) / 10000);
  }
  return Math.max(0, cents);
}
// Batch R2 D-A2-093: the price of one hour of an hourly booking after the hour rules whose band holds that hour (from <= h < to; a band
// with from > to wraps past midnight; from == to covers the whole day). A fixed rule sets the hour's price, a percent rule scales it.
const hourInBand = (r, h) => (r.from_hour === r.to_hour ? true : r.from_hour < r.to_hour ? h >= r.from_hour && h < r.to_hour : h >= r.from_hour || h < r.to_hour);
export function hourRate(listing, rules, hour) {
  let cents = Number(listing.nightly_cents);
  for (const r of rules) {
    if (r.type !== 'hour' || !hourInBand(r, hour)) continue;
    cents = r.mode === 'fixed' ? Number(r.value_cents) : Math.round(cents * (10000 + Number(r.value_bps)) / 10000);
  }
  return Math.max(0, cents);
}
// Batch R2 D-A2-094: named variants of a listing (a king room and a queen room), each with its own count and a per-night price change.
// Ids are short slugs the owner can keep stable; a missing one is assigned by position. Read and written only while CRM_RENTAL_VARIANTS is on.
export const variantsOn = () => config.crm?.rentalVariants === true;
export function cleanVariants(v) {
  let list = v;
  if (typeof list === 'string') { const t = list.trim(); if (!t) return []; try { list = JSON.parse(t); } catch { bad('Variants are not valid'); } }
  if (list == null) return [];
  if (!Array.isArray(list)) bad('Variants are not valid');
  if (list.length > 20) bad('Use up to 20 variants on one listing');
  const seen = new Set();
  return list.map((x, i) => {
    const name = clean(x?.name, 60, 'Variant name', 1);
    let id = String(x?.id ?? '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(id) || seen.has(id)) id = `v${i + 1}`;
    while (seen.has(id)) id = `${id}x`;
    seen.add(id);
    const units = x?.units === undefined || x?.units === '' ? 1 : whole(x.units, 1, 50, 'Variant units');
    const delta = x?.delta_cents !== undefined && x?.delta_cents !== '' ? whole(x.delta_cents, -MAX_CENTS, MAX_CENTS, 'Variant price change') : (centsFrom(x?.delta, 'Variant price change') ?? 0);
    return { id, name, units, delta_cents: delta };
  });
}
export const findVariant = (listing, variantId) => parseJsonList(listing?.variants).find((x) => x.id === String(variantId || '')) || null;
// The whole price of a stay: rentalQuote's checks (nights, guests, add-ons offered), then the nightly rules, the length-of-stay and party-size adjustments, owner-set tax on
// the taxable lines, and the refundable deposit. A listing with no rule, no tax and no deposit prices exactly as before.
export function priceStay(listing, input) {
  // Batch R2 D-A2-094: a chosen variant shifts the per-night price by its own amount before any rule runs.
  let eff = listing;
  if (input.variant_id != null && input.variant_id !== '') {
    if (!variantsOn()) bad('Variants are switched off on this server');
    const v = findVariant(listing, input.variant_id);
    if (!v) bad('That variant is not offered on this listing');
    if (v.delta_cents) eff = { ...listing, nightly_cents: Math.max(0, Number(listing.nightly_cents) + v.delta_cents) };
  }
  // Batch R2 D-A2-099: week and month listings price by whole units over a day-based stay (the listing's price is the per-unit price);
  // the nightly season/weekday rules do not apply to whole units. An hourly listing never prices here (priceHourly does).
  const unit = rateUnitsOn() ? String(listing.rate_unit || 'night') : 'night';
  if (unit === 'hour') bad('This listing is priced by the hour');
  const unitDays = unit === 'week' ? 7 : unit === 'month' ? 30 : 1;
  const base = rentalQuote(eff, input);
  const rules = parseJsonList(listing.price_rules);
  const taxBps = Number(listing.tax_bps || 0); const deposit = Number(listing.deposit_cents || 0);
  const nights = base.nights; const g = base.guests;
  const units = Math.ceil(nights / unitDays);
  if (!rules.length && !taxBps && !deposit) {
    if (unitDays === 1) return { ...base, subtotal_cents: base.total_cents, tax_cents: 0, deposit_cents: 0 };
    const unitTotal = units * Number(eff.nightly_cents);
    const lines = [{ kind: 'nights', label: `${units} ${unit}${units === 1 ? '' : 's'}`, cents: unitTotal }, ...base.lines.slice(1)];
    return { ...base, lines, subtotal_cents: base.total_cents - base.lines[0].cents + unitTotal, tax_cents: 0, deposit_cents: 0, total_cents: base.total_cents - base.lines[0].cents + unitTotal, units };
  }
  let nightly = []; let nightsTotal;
  if (unitDays > 1) nightsTotal = units * Number(eff.nightly_cents);
  else { for (let i = 0; i < nights; i++) { const date = addDay(input.start, i); nightly.push({ date, cents: nightRate(eff, rules, date) }); } nightsTotal = nightly.reduce((s, n) => s + n.cents, 0); }
  const lines = [{ kind: 'nights', label: unitDays > 1 ? `${units} ${unit}${units === 1 ? '' : 's'}` : `${nights} night${nights === 1 ? '' : 's'}`, cents: nightsTotal }];
  const dur = rules.filter((r) => r.type === 'duration' && nights >= r.min_nights).sort((a, b) => b.min_nights - a.min_nights)[0];
  if (dur) { const c = Math.round(nightsTotal * Number(dur.value_bps) / 10000); if (c) lines.push({ kind: 'adjust', label: dur.name || `${dur.min_nights}+ nights`, cents: c }); }
  for (const r of rules.filter((x) => x.type === 'quantity' && g >= x.min_guests)) {
    const c = r.mode === 'fixed' ? Number(r.value_cents) * (unitDays > 1 ? units : nights) : Math.round(nightsTotal * Number(r.value_bps) / 10000);
    if (c) lines.push({ kind: 'adjust', label: r.name || `${r.min_guests}+ guests`, cents: c });
  }
  // fees then add-ons, in the order rentalQuote listed them (base.lines[0] is the flat nights line)
  const fees = parseJsonList(listing.fees); const addons = parseJsonList(listing.addons);
  const extras = [...fees.map((f) => ({ taxable: f.taxable !== false, kind: 'fee' })), ...base.addon_ids.map((id) => ({ taxable: addons.find((a) => Number(a.id) === id)?.taxable !== false, kind: 'addon' }))];
  base.lines.slice(1).forEach((l, i) => lines.push({ kind: extras[i]?.kind || 'fee', label: l.label, cents: l.cents, taxable: extras[i]?.taxable !== false }));
  lines.forEach((l) => { if (l.kind === 'nights' || l.kind === 'adjust') l.taxable = true; });
  const subtotal = lines.reduce((s, l) => s + l.cents, 0);
  const taxable = lines.filter((l) => l.taxable).reduce((s, l) => s + l.cents, 0);
  const tax = Math.round(taxable * taxBps / 10000);
  if (tax) lines.push({ kind: 'tax', label: `Tax (${bpsText(taxBps)})`, cents: tax });
  if (deposit) lines.push({ kind: 'deposit', label: 'Refundable security deposit', cents: deposit, refundable: true });
  return { nights, guests: g, addon_ids: base.addon_ids, nightly, lines: lines.map(({ taxable: _t, ...rest }) => rest), subtotal_cents: subtotal, tax_cents: tax, deposit_cents: deposit, total_cents: subtotal + tax + deposit, ...(unitDays > 1 ? { units } : {}) };
}
// Batch R2 D-A2-099 + D-A2-093: an hourly booking. The listing's price is the per-hour price; each hour is priced by the hour rules whose
// band holds the hour it starts. Guests, add-ons, fees, tax and deposit follow the same checks as a night stay (rentalQuote on a one-night
// stand-in with the night limits lifted); a fee charged "per night" is charged once per hourly booking.
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
export const timeMinutes = (v, label) => { const m = TIME_RE.exec(String(v ?? '').trim()); if (!m) bad(`${label} must be a time like 09:30`); return Number(m[1]) * 60 + Number(m[2]); };
export function priceHourly(listing, input) {
  if (!rateUnitsOn()) bad('Hourly rentals are switched off on this server');
  let eff = listing;
  if (input.variant_id != null && input.variant_id !== '') {
    if (!variantsOn()) bad('Variants are switched off on this server');
    const v = findVariant(listing, input.variant_id);
    if (!v) bad('That variant is not offered on this listing');
    if (v.delta_cents) eff = { ...listing, nightly_cents: Math.max(0, Number(listing.nightly_cents) + v.delta_cents) };
  }
  const date = validDay(input.date || input.start, 'Date');
  const startMin = timeMinutes(input.start_time, 'Start time'); const endMin = timeMinutes(input.end_time, 'End time');
  let mins = endMin - startMin; if (mins <= 0) mins += 1440;
  if (mins % 60 !== 0) bad('Hourly bookings run in whole hours');
  const hours = mins / 60;
  if (hours < 1 || hours > 24) bad('An hourly booking is 1 to 24 hours');
  const base = rentalQuote({ ...eff, min_nights: 1, max_nights: 365 }, { start: date, end: addDay(date, 1), guests: input.guests ?? 1, addonIds: input.addonIds ?? input.addon_ids ?? [] });
  const rules = parseJsonList(listing.price_rules);
  const hourly = []; for (let i = 0; i < hours; i++) { const h = Math.floor(startMin / 60) + i; hourly.push({ hour: h % 24, cents: hourRate(eff, rules, h % 24) }); }
  const hoursTotal = hourly.reduce((s, x) => s + x.cents, 0);
  const lines = [{ kind: 'hours', label: `${hours} hour${hours === 1 ? '' : 's'}`, cents: hoursTotal }];
  for (const r of rules.filter((x) => x.type === 'quantity' && base.guests >= x.min_guests)) {
    const c = r.mode === 'fixed' ? Number(r.value_cents) * hours : Math.round(hoursTotal * Number(r.value_bps) / 10000);
    if (c) lines.push({ kind: 'adjust', label: r.name || `${r.min_guests}+ guests`, cents: c });
  }
  const fees = parseJsonList(listing.fees); const addons = parseJsonList(listing.addons);
  const extras = [...fees.map((f) => ({ taxable: f.taxable !== false, kind: 'fee' })), ...base.addon_ids.map((id) => ({ taxable: addons.find((a) => Number(a.id) === id)?.taxable !== false, kind: 'addon' }))];
  base.lines.slice(1).forEach((l, i) => lines.push({ kind: extras[i]?.kind || 'fee', label: l.label, cents: l.cents, taxable: extras[i]?.taxable !== false }));
  lines.forEach((l) => { if (l.kind === 'hours' || l.kind === 'adjust') l.taxable = true; });
  const taxBps = Number(listing.tax_bps || 0); const deposit = Number(listing.deposit_cents || 0);
  const subtotal = lines.reduce((s, l) => s + l.cents, 0);
  const taxable = lines.filter((l) => l.taxable).reduce((s, l) => s + l.cents, 0);
  const tax = Math.round(taxable * taxBps / 10000);
  if (tax) lines.push({ kind: 'tax', label: `Tax (${bpsText(taxBps)})`, cents: tax });
  if (deposit) lines.push({ kind: 'deposit', label: 'Refundable security deposit', cents: deposit, refundable: true });
  return { hours, guests: base.guests, addon_ids: base.addon_ids, hourly, lines: lines.map(({ taxable: _t, ...rest }) => rest), subtotal_cents: subtotal, tax_cents: tax, deposit_cents: deposit, total_cents: subtotal + tax + deposit, crosses_midnight: endMin <= startMin };
}

// ---------- blocked dates (D-A2-096) ----------
export function cleanBlock(input = {}) {
  const start_date = validDay(input.start_date, 'First blocked date');
  const end_date = input.end_date === undefined || input.end_date === '' ? start_date : validDay(input.end_date, 'Last blocked date');
  if (end_date < start_date) bad('The last blocked date must not be before the first');
  if ((D(end_date) - D(start_date)) / 86400000 > 730) bad('Block up to two years at a time');
  return { start_date, end_date, reason: clean(input.reason, 160, 'Reason') };
}
// Both end days are blocked. A stay [start, end) holds the nights start .. end - 1.
export const blockHits = (b, start, end) => start <= b.end_date && end > b.start_date;

// ---------- self-service cancellation (D-A2-040) ----------
// cancel_days = how many whole days before check-in a guest may still cancel on their own. 0 = the guest cannot (the host does it).
export function cancelProblem(cancelDays, startDate, today) {
  const days = Number(cancelDays || 0);
  if (!days) return 'This stay can only be cancelled by the host. Please contact them.';
  const left = Math.round((D(startDate) - D(today)) / 86400000);
  if (left < days) return `This stay could be cancelled up to ${days} day${days === 1 ? '' : 's'} before check-in. That time has passed, so please contact the host.`;
  return null;
}
export const stayToken = (secret, bookingId) => crypto.createHmac('sha256', String(secret)).update(`rental-stay:${bookingId}`).digest('hex');
export const newStaySecret = () => crypto.randomBytes(16).toString('hex');
export function stayTokenOk(secret, bookingId, token) {
  if (!secret || typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return false;
  return crypto.timingSafeEqual(Buffer.from(stayToken(secret, bookingId)), Buffer.from(token));
}
export const stayPath = (listingToken, bookingId, secret) => `/r/${listingToken}/stay/${bookingId}?t=${stayToken(secret, bookingId)}`;

// ---------- booking messages (D-A2-100) ----------
export const NOTICE_KINDS = ['booked', 'changed', 'cancelled'];
export const NOTICE_AUDIENCES = ['guest', 'staff'];
export const NOTICE_CHANNELS = ['email', 'sms', 'inapp', 'whatsapp']; // the guest gets email, text or WhatsApp; your team gets an alert. Batch R2 D-A2-041: whatsapp is accepted only while CRM_RENTAL_WHATSAPP is on (cleanNotice/defaultNotice gate it).
export const waNoticesOn = () => config.crm?.rentalWhatsapp === true;
export const NOTICE_JOB = 'crm_rental_notice';
export const NOTICE_VARS = ['name', 'first_name', 'listing', 'check_in', 'check_out', 'guests', 'total', 'cancel_link', 'business'];
export const KIND_LABEL = { booked: 'Booking confirmed', changed: 'Booking changed', cancelled: 'Booking cancelled' };
const DEFAULTS = {
  guest: {
    booked: { subject: 'Your stay is booked: {{listing}}', body: 'Hi {{first_name}}, your stay at {{listing}} is booked from {{check_in}} to {{check_out}} ({{guests}} guests). Total {{total}}.\n{{cancel_link}}' },
    changed: { subject: 'Your stay changed: {{listing}}', body: 'Hi {{first_name}}, your stay at {{listing}} is now {{check_in}} to {{check_out}}. Total {{total}}.\n{{cancel_link}}' },
    cancelled: { subject: 'Stay cancelled: {{listing}}', body: 'Hi {{first_name}}, your stay at {{listing}} ({{check_in}} to {{check_out}}) was cancelled.' },
  },
  staff: {
    booked: { subject: 'New stay: {{listing}}', body: '{{name}} booked {{listing}}, {{check_in}} to {{check_out}}, {{guests}} guests, {{total}}.' },
    changed: { subject: 'Stay changed: {{listing}}', body: '{{name}} now stays at {{listing}}, {{check_in}} to {{check_out}}.' },
    cancelled: { subject: 'Stay cancelled: {{listing}}', body: '{{name}} cancelled {{listing}} ({{check_in}} to {{check_out}}).' },
  },
};
export function defaultNotice(kind, audience, channel) {
  if (!NOTICE_KINDS.includes(kind) || !NOTICE_AUDIENCES.includes(audience) || !NOTICE_CHANNELS.includes(channel)) bad('Unknown message');
  const d = DEFAULTS[audience][kind];
  if ((audience === 'staff') !== (channel === 'inapp')) bad('The guest gets an email or a text message; your team gets an alert');
  if (channel === 'whatsapp' && !waNoticesOn()) bad('WhatsApp rental messages are switched off on this server');
  return { kind, audience, channel, subject: channel === 'email' || channel === 'inapp' ? d.subject : '', body: d.body };
}
export function cleanNotice(input, existing = null) {
  const kind = String(input.kind ?? existing?.kind ?? ''); const audience = String(input.audience ?? existing?.audience ?? ''); const channel = String(input.channel ?? existing?.channel ?? '');
  if (!NOTICE_KINDS.includes(kind)) bad('Choose booked, changed or cancelled');
  if (!NOTICE_AUDIENCES.includes(audience)) bad('Choose the guest or your team');
  if (!NOTICE_CHANNELS.includes(channel)) bad('Choose email, text message or an alert for your team');
  if (channel === 'whatsapp' && !waNoticesOn()) bad('WhatsApp rental messages are switched off on this server');
  const def = defaultNotice(kind, audience, channel);
  const subject = input.subject !== undefined ? String(input.subject).replace(/[\r\n]+/g, ' ').trim() : (existing?.subject ?? def.subject);
  const body = input.body !== undefined ? String(input.body).replace(/\r\n?/g, '\n').trim() : (existing?.body ?? def.body);
  if (!body) bad('Write the message');
  if (body.length > 1500) bad('A message is at most 1500 characters');
  if (subject.length > 200) bad('A subject is at most 200 characters');
  if ((channel === 'email' || channel === 'inapp') && !subject) bad('Add a subject');
  const on = input.enabled !== undefined ? ['1', 'true', 'on', 'yes', true, 1].includes(Array.isArray(input.enabled) ? input.enabled[input.enabled.length - 1] : input.enabled) : (existing ? !!Number(existing.enabled) : false);
  // Batch R2 D-A2-041: a WhatsApp notice may name an approved template, used when the 24-hour window is closed (same as calendar notices).
  const waTemplate = channel === 'whatsapp' ? clean(input.wa_template ?? existing?.wa_template ?? '', 120, 'WhatsApp template') : '';
  return { kind, audience, channel, enabled: on ? 1 : 0, subject: channel === 'sms' || channel === 'whatsapp' ? '' : subject, body, wa_template: waTemplate };
}
// {{name}} style fields only; anything not listed is removed, never evaluated.
export function renderNotice(text, vars) {
  return String(text || '').replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_, k) => (NOTICE_VARS.includes(k) ? String(vars[k] ?? '') : ''));
}
export { nightsBetween };
