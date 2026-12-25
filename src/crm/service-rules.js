// Pure rules for the Calendars services menu, staff, add-ons, rooms and equipment, event calendars, guests, video meeting
// settings and rentals (GHL parity wave 2, lane 18). No database, no clock: unit-tested on their own. Used by
// src/crm/calendar-services.js, src/crm/calendar.js and src/crm/rentals.js.

export class RuleError extends Error { constructor(statusCode, message) { super(message); this.statusCode = statusCode; this.crm = true; } }
const fail = (status, message) => { throw new RuleError(status, message); };

const text = (v, { max, min = 0, label }) => {
  if (v != null && typeof v !== 'string' && typeof v !== 'number') fail(400, `${label} must be text`);
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  if (s.length < min) fail(400, `${label} is required`);
  if (s.length > max) fail(400, `${label} is too long`);
  return s;
};
const whole = (v, lo, hi, label) => {
  const n = Number(v);
  if (v === '' || v == null || !Number.isInteger(n) || n < lo || n > hi) fail(400, `${label} must be a whole number from ${lo} to ${hi}`);
  return n;
};
const flag = (v, fallback) => (v === undefined ? fallback : ['1', 'true', 'on', true, 1].includes(v));
const MAX_PRICE_CENTS = 1000000000; // $10,000,000

// "125", "125.5", "$1,250.00" -> integer cents. Empty -> null (no price). Anything else is refused, never guessed.
export function centsFrom(v, label = 'Price') {
  if (v == null || v === '') return null;
  const raw = String(v).trim().replace(/^\$/, '');
  if (!/^(\d+|\d{1,3}(,\d{3})+)(\.\d{1,2})?$/.test(raw)) fail(400, `${label} must be a dollar amount like 125 or 125.50`);
  const cents = Math.round(Number(raw.replace(/,/g, '')) * 100);
  if (cents > MAX_PRICE_CENTS) fail(400, `${label} is too large`);
  return cents;
}
export const dollars = (cents) => (cents == null ? '' : `$${(Number(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const priceIn = (input, existing) => {
  if (input.price !== undefined) return centsFrom(input.price);
  if (input.price_cents !== undefined) return input.price_cents === '' || input.price_cents === null ? null : whole(input.price_cents, 0, MAX_PRICE_CENTS, 'Price');
  return existing ? (existing.price_cents == null ? null : Number(existing.price_cents)) : null;
};

// ---------- services ----------
export function normalizeService(input, existing = null) {
  const has = (k) => input[k] !== undefined;
  const out = {
    name: has('name') || !existing ? text(input.name, { max: 120, min: 1, label: 'Service name' }) : existing.name,
    description: has('description') ? text(input.description, { max: 500, label: 'Description' }) : (existing?.description ?? ''),
    category: has('category') ? text(input.category, { max: 60, label: 'Category' }) : (existing?.category ?? ''),
    duration_minutes: has('duration_minutes') || !existing ? whole(input.duration_minutes ?? 30, 5, 480, 'Length') : Number(existing.duration_minutes),
    buffer_minutes: has('buffer_minutes') ? whole(input.buffer_minutes || 0, 0, 240, 'Buffer') : Number(existing?.buffer_minutes ?? 0),
    price_cents: priceIn(input, existing),
    ask_location: flag(Array.isArray(input.ask_location) ? input.ask_location[input.ask_location.length - 1] : input.ask_location, existing ? !!Number(existing.ask_location) : false), // W3.2 D-A2-038
    active: flag(input.active, existing ? !!existing.active : true),
  };
  if (out.duration_minutes % 5 || out.buffer_minutes % 5) fail(400, 'Length and buffer use five-minute steps');
  return out;
}
export function normalizeAddon(input, existing = null) {
  const has = (k) => input[k] !== undefined;
  const out = {
    name: has('name') || !existing ? text(input.name, { max: 120, min: 1, label: 'Add-on name' }) : existing.name,
    minutes: has('minutes') ? whole(input.minutes || 0, 0, 240, 'Extra time') : Number(existing?.minutes ?? 0),
    price_cents: priceIn(input, existing),
    active: flag(input.active, existing ? !!existing.active : true),
  };
  if (out.minutes % 5) fail(400, 'Extra time uses five-minute steps');
  return out;
}
export const RESOURCE_KINDS = ['room', 'equipment'];
export function normalizeResource(input, existing = null) {
  const has = (k) => input[k] !== undefined;
  const kind = has('kind') || !existing ? input.kind : existing.kind;
  if (!RESOURCE_KINDS.includes(kind)) fail(400, 'Choose room or equipment');
  return {
    kind,
    name: has('name') || !existing ? text(input.name, { max: 120, min: 1, label: 'Name' }) : existing.name,
    quantity: has('quantity') || !existing ? whole(input.quantity ?? 1, 1, 500, 'Quantity') : Number(existing.quantity),
    active: flag(input.active, existing ? !!existing.active : true),
  };
}
export function normalizeLocation(input, existing = null) {
  const has = (k) => input[k] !== undefined;
  return {
    name: has('name') || !existing ? text(input.name, { max: 120, min: 1, label: 'Location name' }) : existing.name,
    address: has('address') ? text(input.address, { max: 300, label: 'Address' }) : (existing?.address ?? ''),
    active: flag(input.active, existing ? !!existing.active : true),
  };
}
export const MAX_ADDONS_PER_BOOKING = 10;
// Minutes a service booking holds: the service plus every chosen add-on. Capped at 12 hours.
export function totalMinutes(serviceMinutes, addonMinutes = []) {
  const t = Number(serviceMinutes) + addonMinutes.reduce((s, m) => s + Number(m || 0), 0);
  if (!Number.isFinite(t) || t < 5) fail(400, 'This booking has no length');
  if (t > 720) fail(400, 'Service and add-ons together are longer than 12 hours');
  return t;
}
export function totalPrice(servicePrice, addonPrices = []) {
  const all = [servicePrice, ...addonPrices];
  if (all.every((p) => p == null)) return null;
  return all.reduce((s, p) => s + Number(p || 0), 0);
}
// Ids from "1,2,3" or an array: whole, positive, unique, at most MAX_ADDONS_PER_BOOKING, sorted (so the same choice always hashes the same).
export function idList(v, label = 'Add-on') {
  const raw = Array.isArray(v) ? v : v == null || v === '' ? [] : String(v).split(',');
  const ids = [...new Set(raw.map((x) => String(x).trim()).filter(Boolean).map((x) => { const n = Number(x); if (!Number.isSafeInteger(n) || n <= 0) fail(400, `${label} is invalid`); return n; }))].sort((a, b) => a - b);
  if (ids.length > MAX_ADDONS_PER_BOOKING) fail(400, `Choose up to ${MAX_ADDONS_PER_BOOKING} ${label.toLowerCase()}s`);
  return ids;
}

// ---------- rooms and equipment ----------
// reservations: [{ s, e, qty }] already holding the resource. A request for `qty` over [from, to) fits when the units
// held by every reservation that overlaps the range, plus qty, stay within `quantity`. (Reservations are treated as
// all overlapping the whole request, which can only refuse a slot that is actually free, never double-book one.)
export function resourceFits(quantity, qty, reservations, from, to) {
  if (qty > quantity) return false;
  // Peak concurrent use inside [from, to): sweep the overlapping reservations' edges.
  const hits = reservations.filter((r) => r.s < to && r.e > from);
  const edges = [from, ...hits.flatMap((r) => [Math.max(r.s, from), Math.min(r.e, to)])];
  let peak = 0;
  for (const t of edges) {
    const inUse = hits.filter((r) => r.s <= t && r.e > t).reduce((sum, r) => sum + Number(r.qty), 0);
    if (inUse > peak) peak = inUse;
  }
  return peak + qty <= quantity;
}

// ---------- event calendars ----------
export function normalizeEvent(input, existing = null) {
  const has = (k) => input[k] !== undefined;
  const start = has('start_ms') || !existing ? Number(input.start_ms) : Number(existing.start_ms);
  const end = has('end_ms') || !existing ? Number(input.end_ms) : Number(existing.end_ms);
  if (!Number.isFinite(start) || !Number.isFinite(end)) fail(400, 'Choose when the event starts and ends');
  if (end <= start) fail(400, 'The event must end after it starts');
  if (end - start > 14 * 86400000) fail(400, 'An event can last up to 14 days');
  if (start % 60000 || end % 60000) fail(400, 'Use whole minutes');
  return {
    title: has('title') || !existing ? text(input.title, { max: 160, min: 1, label: 'Event title' }) : existing.title,
    description: has('description') ? text(input.description, { max: 1000, label: 'Description' }) : (existing?.description ?? ''),
    location: has('location') ? text(input.location, { max: 200, label: 'Location' }) : (existing?.location ?? ''),
    capacity: has('capacity') || !existing ? whole(input.capacity ?? 20, 1, 5000, 'Seats') : Number(existing.capacity),
    start_ms: start, end_ms: end,
  };
}

// ---------- guests ----------
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const MAX_GUESTS = 20;
// Accepts [{ name, email }], JSON of that, or text lines: "Name <email>", "Name, email" or just "email".
export function parseGuests(input, max) {
  let list = input;
  if (typeof list === 'string') {
    const t = list.trim();
    if (!t) list = [];
    else if (t.startsWith('[')) { try { list = JSON.parse(t); } catch { fail(400, 'Guests are not valid'); } }
    else list = t.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((line) => {
      const m = /^(.*?)[\s,;]*<([^>]+)>\s*$/.exec(line) || /^(.*?)\s*[,;]\s*([^,;\s]+@[^,;\s]+)\s*$/.exec(line);
      if (m) return { name: m[1], email: m[2] };
      return EMAIL.test(line) ? { name: '', email: line } : { name: line, email: '' };
    });
  }
  if (list == null) list = [];
  if (!Array.isArray(list)) fail(400, 'Guests are not valid');
  if (!list.length) return [];
  if (!max) fail(400, 'This calendar does not take guests');
  if (list.length > Math.min(max, MAX_GUESTS)) fail(400, `Add up to ${Math.min(max, MAX_GUESTS)} guests`);
  const seen = new Set();
  return list.map((g) => {
    const name = text(g?.name, { max: 120, label: 'Guest name' });
    const email = String(g?.email ?? '').trim().toLowerCase();
    if (!EMAIL.test(email)) fail(400, `Enter a valid email for ${name || 'each guest'}`);
    if (seen.has(email)) fail(400, `${email} is listed twice`);
    seen.add(email);
    return { name, email };
  });
}

// ---------- video meetings ----------
export const MEETING_PROVIDERS = ['none', 'custom', 'zoom'];
export function normalizeMeeting(input, existing = null, { extraProviders = [] } = {}) {
  const has = (k) => input[k] !== undefined;
  const provider = has('meeting_provider') ? String(input.meeting_provider || 'none') : (existing?.meeting_provider ?? 'none');
  // Batch R2 S-347: 'google_meet' and 'teams' join the list only when the caller passes them (CRM_MEET_PROVIDERS on), keeping this module pure.
  if (![...MEETING_PROVIDERS, ...extraProviders].includes(provider)) fail(400, extraProviders.length ? 'Choose no video link, your own link, Zoom, Google Meet or Teams' : 'Choose no video link, your own link, or Zoom');
  let url = has('meeting_url') ? String(input.meeting_url ?? '').trim() : (existing?.meeting_url ?? '');
  if (provider !== 'custom') url = '';
  else {
    if (!url) fail(400, 'Enter the meeting link to use');
    if (url.length > 500 || !/^https:\/\/[^\s]+$/i.test(url)) fail(400, 'The meeting link must start with https://');
  }
  return { meeting_provider: provider, meeting_url: url };
}
export function maxGuestsIn(input, existing = 0) {
  return input.max_guests === undefined || input.max_guests === '' ? Number(existing || 0) : whole(input.max_guests, 0, MAX_GUESTS, 'Guests per booking');
}

// ---------- rentals ----------
export const FEE_UNITS = ['stay', 'night', 'guest'];
const DATE = /^\d{4}-\d{2}-\d{2}$/;
export function validDay(v, label = 'Date') {
  const s = String(v ?? '');
  const t = Date.parse(`${s}T12:00:00Z`);
  if (!DATE.test(s) || !Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== s) fail(400, `${label} must be a valid date`);
  return s;
}
export function nightsBetween(start, end) {
  validDay(start, 'Check-in'); validDay(end, 'Check-out');
  const n = Math.round((Date.parse(`${end}T12:00:00Z`) - Date.parse(`${start}T12:00:00Z`)) / 86400000);
  if (n < 1) fail(400, 'Check-out must be after check-in');
  return n;
}
// The stays [s, e) overlap when one begins before the other ends (checking out the day another checks in is fine).
export const stayOverlaps = (aStart, aEnd, bStart, bEnd) => aStart < bEnd && bStart < aEnd;

function feesIn(v) {
  let list = v;
  if (typeof list === 'string') { const t = list.trim(); list = !t ? [] : t.startsWith('[') ? JSON.parse(t) : t.split(/\r?\n/).filter((l) => l.trim()).map((l) => { const [name, amount, per, tax] = l.split('|').map((x) => x.trim()); return { name, cents: centsFrom(amount, 'Fee'), per: per || 'stay', taxable: !/^(untaxed|no|false|0)$/i.test(tax || '') }; }); }
  if (!Array.isArray(list)) fail(400, 'Fees are not valid');
  if (list.length > 10) fail(400, 'Use up to 10 additional fees');
  return list.map((f) => {
    const cents = f.cents !== undefined ? whole(f.cents, 0, MAX_PRICE_CENTS, 'Fee') : centsFrom(f.amount, 'Fee');
    if (cents == null) fail(400, 'Each fee needs an amount');
    const per = f.per || 'stay';
    if (!FEE_UNITS.includes(per)) fail(400, 'A fee is per stay, per night or per guest');
    return { name: text(f.name, { max: 80, min: 1, label: 'Fee name' }), cents, per, ...(f.taxable === false ? { taxable: false } : {}) }; // W3.2 D-A2-095: a fee may be left out of the tax
  });
}
function addonsIn(v) {
  let list = v;
  if (typeof list === 'string') { const t = list.trim(); list = !t ? [] : t.startsWith('[') ? JSON.parse(t) : t.split(/\r?\n/).filter((l) => l.trim()).map((l) => { const [name, amount, tax] = l.split('|').map((x) => x.trim()); return { name, cents: centsFrom(amount, 'Add-on'), taxable: !/^(untaxed|no|false|0)$/i.test(tax || '') }; }); }
  if (!Array.isArray(list)) fail(400, 'Add-ons are not valid');
  if (list.length > 10) fail(400, 'Use up to 10 rental add-ons');
  return list.map((a, i) => {
    const cents = a.cents !== undefined ? whole(a.cents, 0, MAX_PRICE_CENTS, 'Add-on') : centsFrom(a.amount, 'Add-on');
    if (cents == null) fail(400, 'Each add-on needs a price');
    return { id: i + 1, name: text(a.name, { max: 80, min: 1, label: 'Add-on name' }), cents, ...(a.taxable === false ? { taxable: false } : {}) };
  });
}
export function normalizeListing(input, existing = null) {
  const has = (k) => input[k] !== undefined;
  const nightly = has('nightly') ? centsFrom(input.nightly, 'Nightly rate') : has('nightly_cents') ? whole(input.nightly_cents, 0, MAX_PRICE_CENTS, 'Nightly rate') : (existing ? Number(existing.nightly_cents) : null);
  if (nightly == null) fail(400, 'Enter the nightly rate');
  const out = {
    name: has('name') || !existing ? text(input.name, { max: 120, min: 1, label: 'Listing name' }) : existing.name,
    description: has('description') ? text(input.description, { max: 1000, label: 'Description' }) : (existing?.description ?? ''),
    nightly_cents: nightly,
    min_nights: has('min_nights') ? whole(input.min_nights || 1, 1, 365, 'Minimum nights') : Number(existing?.min_nights ?? 1),
    max_nights: has('max_nights') ? whole(input.max_nights || 0, 0, 365, 'Maximum nights') : Number(existing?.max_nights ?? 0),
    max_guests: has('max_guests') ? whole(input.max_guests || 1, 1, 100, 'Guests') : Number(existing?.max_guests ?? 2),
    fees: has('fees') ? feesIn(input.fees) : (existing ? parseJsonList(existing.fees) : []),
    addons: has('addons') ? addonsIn(input.addons) : (existing ? parseJsonList(existing.addons) : []),
    active: flag(input.active, existing ? !!existing.active : true),
  };
  if (out.max_nights && out.max_nights < out.min_nights) fail(400, 'Maximum nights cannot be below the minimum');
  return out;
}
export function parseJsonList(v) { try { const x = typeof v === 'string' ? JSON.parse(v || '[]') : v; return Array.isArray(x) ? x : []; } catch { return []; } }

// listing: a normalized listing (or its row). Returns every line of the price in integer cents; nothing is estimated.
export function rentalQuote(listing, { start, end, guests = 1, addonIds = [] }) {
  const nights = nightsBetween(start, end);
  const min = Number(listing.min_nights || 1); const max = Number(listing.max_nights || 0);
  if (nights < min) fail(409, `This listing needs at least ${min} night${min === 1 ? '' : 's'}`);
  if (max && nights > max) fail(409, `This listing allows at most ${max} nights`);
  const g = whole(guests, 1, 100, 'Guests');
  if (g > Number(listing.max_guests)) fail(409, `This listing sleeps up to ${listing.max_guests} guests`);
  const lines = [{ label: `${nights} night${nights === 1 ? '' : 's'}`, cents: Number(listing.nightly_cents) * nights }];
  for (const f of parseJsonList(listing.fees)) lines.push({ label: f.name, cents: Number(f.cents) * (f.per === 'night' ? nights : f.per === 'guest' ? g : 1) });
  const addons = parseJsonList(listing.addons);
  const chosen = idList(addonIds, 'Add-on');
  for (const id of chosen) {
    const a = addons.find((x) => Number(x.id) === id);
    if (!a) fail(400, 'That add-on is not offered');
    lines.push({ label: a.name, cents: Number(a.cents) });
  }
  return { nights, guests: g, addon_ids: chosen, lines, total_cents: lines.reduce((s, l) => s + l.cents, 0) };
}
