// Lead Builder engine (LEAD_BUILDER=1): provider-agnostic campaign →
// segmented lead list, modeled on the Treg cost discipline (research note:
// lead-builder-treg-research-2026-12-22.md) but built as our own engine.
//
// Invariants this module enforces, in code:
//   - Adapters are CATALOG ENTRIES (capability · billing unit · unit
//     price), never hard-coded vendor calls. A run QUOTES from the catalog
//     before it fetches anything.
//   - Money is integer micro-dollars (Treg's X-Treg-Cost-Micro unit).
//     The campaign cap is a HARD STOP: a charge that would cross it is
//     refused whole, and the run stops — it never warns and continues.
//   - BYO-key ladder: an adapter whose credential we already hold
//     (DataForSEO today) is the one that runs; gateway people providers
//     slot in later as new catalog entries with no engine change.
//   - The people layer is an interface. With no people adapter
//     configured, every person field is the literal string 'missing'.
//     Nothing in this module ever invents a name, email or phone.
//   - Every record ships outreachReady=false. A list becomes outreach
//     only after the DNC/consent scrub, which is a different surface.

export const MICRO_PER_DOLLAR = 1_000_000;
export const dollarsToMicro = (n) => Math.round(Number(n || 0) * MICRO_PER_DOLLAR);
export const microToDollars = (micro) => Number(micro || 0) / MICRO_PER_DOLLAR;

// ---------------------------------------------------------------- catalog
// unitPriceMicro for the DataForSEO entries mirrors the repo's own
// PRICE_ESTIMATE table (src/data/dataforseo.js) — the reservation
// estimate; the provider's settled charge stays authoritative in the
// live adapter. People prices are the published Treg-catalog rates from
// the research note; the adapter is a stub (configured:false) in this
// pass, so those prices quote nothing and are never charged.
export const ADAPTERS = [
  {
    id: 'dataforseo-maps-serp',
    provider: 'DataForSEO (own key)',
    label: 'Local businesses — Google Maps SERP (live)',
    capabilities: ['business_search'],
    billingUnit: 'per_call',
    unitPriceMicro: 3000, // serp/google/maps/live/advanced estimate, src/data/dataforseo.js
    endpoint: 'serp/google/maps/live/advanced',
    configured: true, // fleet credential, resolved at call time by src/data/dataforseo.js
    credential: 'own-key',
  },
  {
    id: 'dataforseo-business-listings',
    provider: 'DataForSEO (own key)',
    label: 'Local businesses — Business Listings search (live)',
    capabilities: ['business_search'],
    billingUnit: 'per_call',
    unitPriceMicro: 10000, // business_data/business_listings/search/live estimate
    endpoint: 'business_data/business_listings/search/live',
    configured: true,
    credential: 'own-key',
  },
  {
    id: 'people-treg-shaped',
    provider: 'People gateway (Treg-shaped) — not connected',
    label: 'People by role — work email / mobile (stub)',
    capabilities: ['people_search', 'email_find', 'phone_find'],
    billingUnit: 'per_success',
    unitPriceMicro: 8900, // published verified-work-email rate (Tomba via Treg catalog); a miss settles $0
    endpoint: null,
    configured: false, // no key, no calls in this pass — peopleFor() returns 'missing'
    credential: 'none',
  },
];

export function adapterById(id) {
  return ADAPTERS.find((a) => a.id === id) || null;
}

export function adaptersFor(capability, { configuredOnly = false } = {}) {
  return ADAPTERS.filter((a) => a.capabilities.includes(capability) && (!configuredOnly || a.configured));
}

// ------------------------------------------------------------------- spec
const STATE_NAMES = {
  KY: 'Kentucky', TX: 'Texas', TN: 'Tennessee', OH: 'Ohio', IN: 'Indiana',
  NC: 'North Carolina', SC: 'South Carolina', GA: 'Georgia', FL: 'Florida',
  VA: 'Virginia', WV: 'West Virginia', IL: 'Illinois', MO: 'Missouri',
};

// US state / territory codes — the same set the CRM contact write path
// validates against (src/crm/contacts-extra.js regionOf).
const US_STATE_CODES = new Set('AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR VI GU AS MP'.split(' '));

// Parse city/state out of a free-form address (DataForSEO place shape:
// "1200 Versailles Rd, Lexington, KY 40504"). ONLY the unambiguous
// trailing patterns parse — "…, City, ST" or "…, City, ST ZIP" with a
// valid 2-letter US state code. Anything else returns null: a guessed
// city/state would silently misroute the GTM waterfall's geo tier, so
// an unparseable address leaves the fields empty, never invented.
// Shared by the CRM push (lead-builder.js pushRunToCrm) and the
// backfill-contact-locations action — one implementation, both paths.
export function parseCityState(address) {
  const s = String(address || '').trim();
  if (!s) return null;
  const m = s.match(/,\s*([^,]+?)\s*,\s*([A-Za-z]{2})(?:\s+(\d{5}(?:-\d{4})?))?\s*$/);
  if (!m) return null;
  const state = m[2].toUpperCase();
  if (!US_STATE_CODES.has(state)) return null;
  const city = m[1].trim().replace(/\s+/g, ' ');
  if (!city || city.length > 80) return null;
  return { city, state };
}

// Deterministic light parse of a plain-English brief. It fills only what
// it can point at in the text; everything else lands in `missing` and is
// reported, never guessed. Explicit params always win over the brief.
export function parseBrief(brief) {
  const text = String(brief || '');
  const out = { category: null, geoLabel: null, capMicro: null, wantsNoWebsite: false };
  const cap = text.match(/\$\s*(\d+(?:\.\d{1,2})?)/);
  if (cap) out.capMicro = dollarsToMicro(Number(cap[1]));
  const geo = text.match(/\bin\s+([A-Z][A-Za-z .]+?,\s*[A-Z]{2})\b/) || text.match(/\bin\s+([A-Z][A-Za-z .]+?)(?=\s+(?:with|under|\$)|$)/);
  if (geo) out.geoLabel = geo[1].trim();
  if (out.geoLabel) {
    const before = text.slice(0, text.toLowerCase().indexOf(' in ')).trim();
    const noun = before.replace(/^(every|all|the|find|get|list)\s+/i, '').trim().toLowerCase();
    if (noun && noun.length <= 40 && !/\$/.test(noun)) {
      out.category = noun.endsWith('s') ? noun : `${noun}s`;
    }
  }
  out.wantsNoWebsite = /no website|without (a )?website/i.test(text);
  return out;
}

// Build the stored campaign spec. Returns { spec, missing } — missing
// names every field the run needs that neither the brief nor params
// supplied. A spec with a missing cap must never run.
export function buildSpec(input = {}) {
  const fromBrief = input.brief ? parseBrief(input.brief) : {};
  const missing = [];
  const category = input.category || fromBrief.category || null;
  if (!category) missing.push('category');
  const geoLabel = input.geoLabel || input.geo_label || fromBrief.geoLabel || null;
  if (!geoLabel) missing.push('geo');
  const locationName = canonicalLocationName(input.locationName || input.location_name || null);
  if (!locationName) missing.push('location_name');
  let capMicro = null;
  if (input.capUsd != null || input.cap_usd != null) capMicro = dollarsToMicro(input.capUsd ?? input.cap_usd);
  else if (input.capMicro != null) capMicro = Math.round(Number(input.capMicro));
  else if (fromBrief.capMicro) capMicro = fromBrief.capMicro;
  if (!capMicro || capMicro <= 0) { capMicro = capMicro || null; missing.push('cap'); }
  const spec = {
    kind: input.kind || 'local',
    category,
    geo: { label: geoLabel, locationName },
    signals: {
      website: input.signals?.website !== false,
      rating: input.signals?.rating !== false,
      reviews: input.signals?.reviews !== false,
    },
    focusNoWebsite: !!(input.focusNoWebsite || fromBrief.wantsNoWebsite),
    roles: Array.isArray(input.roles) ? input.roles.map(String) : ['owner', 'office manager'],
    capMicro,
    limit: Math.max(1, Math.min(1000, Number(input.limit || 200))),
    depth: Math.max(10, Math.min(700, Number(input.depth || 100))),
    businessAdapter: input.businessAdapter || 'dataforseo-maps-serp',
    peopleAdapter: input.peopleAdapter || 'people-treg-shaped',
  };
  return { spec, missing };
}

// DataForSEO location_name for a "City, ST" label, when the state is one
// we know. Returns null rather than guessing an unknown state.
export function locationNameFor(geoLabel) {
  const m = String(geoLabel || '').match(/^(.+?),\s*([A-Z]{2})$/);
  if (!m || !STATE_NAMES[m[2]]) return null;
  return `${m[1].trim()},${STATE_NAMES[m[2]]},United States`;
}

// The location_name a DataForSEO task may carry. The Maps SERP and
// Business Listings endpoints reject the short "City, ST" form (task
// error 40501, Invalid Field: 'location_name') and want the canonical
// "City,State,United States" — campaigns 1 and 2 were stored with the
// short form (passed explicitly at create time, so the label-derived
// fill in the create handler never ran) and every run died at the
// provider. A short-form input is converted; anything else (already
// canonical, or a name we cannot parse) passes through untouched for
// the provider to judge — never invented.
export function canonicalLocationName(name) {
  if (name == null || name === '') return null;
  return locationNameFor(name) || String(name);
}

// ------------------------------------------------------------------ quote
// The pre-run quote: what the catalog says this campaign will cost,
// computed before a single fetch. Business search is per_call (one Maps
// call per page of `depth`); people lookups are per_success and quote
// only when a people adapter is configured — the stub quotes $0 because
// it will charge $0 and return 'missing'.
export function quoteRun(spec, { expectedResults = null } = {}) {
  const lines = [];
  const biz = adapterById(spec.businessAdapter);
  const expected = expectedResults ?? spec.limit;
  const calls = Math.max(1, Math.ceil(Math.min(expected, spec.limit) / spec.depth));
  if (biz) lines.push({ adapterId: biz.id, calls, billingUnit: biz.billingUnit, unitPriceMicro: biz.unitPriceMicro, estMicro: calls * biz.unitPriceMicro });
  const people = adapterById(spec.peopleAdapter);
  if (people && people.configured && spec.roles.length) {
    const lookups = expected * spec.roles.length;
    lines.push({ adapterId: people.id, calls: lookups, billingUnit: people.billingUnit, unitPriceMicro: people.unitPriceMicro, estMicro: lookups * people.unitPriceMicro });
  }
  const estMicro = lines.reduce((n, l) => n + l.estMicro, 0);
  return { lines, estMicro, estUsd: microToDollars(estMicro), withinCap: spec.capMicro != null && estMicro <= spec.capMicro };
}

// ----------------------------------------------------------------- ledger
// Per-run cost ledger. charge() is the hard stop: it returns false and
// spends nothing when the charge would cross the cap.
export function createLedger(capMicro) {
  const cap = Math.max(0, Math.round(Number(capMicro || 0)));
  return {
    capMicro: cap,
    spentMicro: 0,
    entries: [],
    get remainingMicro() { return cap - this.spentMicro; },
    charge(amountMicro, label) {
      const amount = Math.max(0, Math.round(Number(amountMicro || 0)));
      if (this.spentMicro + amount > cap) return false;
      this.spentMicro += amount;
      this.entries.push({ label: String(label || ''), amountMicro: amount, spentAfterMicro: this.spentMicro });
      return true;
    },
  };
}

// ------------------------------------------------------------ segmentation
export function ratingBand(rating) {
  if (rating == null || Number.isNaN(Number(rating)) || Number(rating) <= 0) return 'unrated';
  const r = Number(rating);
  if (r < 4.0) return 'low';
  if (r < 4.5) return 'mid';
  return 'high';
}

export function reviewBand(count) {
  const n = Math.max(0, Number(count || 0));
  if (n === 0) return 'none';
  if (n <= 25) return 'few';
  if (n <= 100) return 'some';
  return 'many';
}

export function websiteSignal(rec) {
  return rec.website ? 'has-website' : 'no-website';
}

// Segment one normalized business record: segment key + tags. The
// no-website cell is the pitch segment for the local playbook and is
// tagged so a list can be filtered to it without re-segmenting.
export function segmentRecord(rec, spec) {
  const website = websiteSignal(rec);
  const rating = ratingBand(rec.rating);
  const reviews = reviewBand(rec.reviews);
  const tags = [website, `rating:${rating}`, `reviews:${reviews}`];
  if (website === 'no-website') tags.push('pitch:no-website');
  if (spec?.focusNoWebsite && website === 'no-website') tags.push('pitch:focus');
  return { segmentKey: `${website}|${rating}|${reviews}`, tags };
}

// ----------------------------------------------------------------- dedupe
export function normalizePhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
}

// Identity of a business for dedupe: phone first (formatting-proof),
// then the provider's place id, then normalized name + address.
export function dedupeKey(rec) {
  const phone = normalizePhone(rec.phone);
  if (phone) return `phone:${phone}`;
  if (rec.placeId) return `place:${rec.placeId}`;
  const name = String(rec.name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const addr = String(rec.address || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return `name:${name}|${addr}`;
}

// ----------------------------------------------------------------- people
// The people layer. With no configured people adapter this returns one
// entry per requested role with every field the literal string
// 'missing'. When a real adapter is configured later it replaces this
// function behind the same shape — callers never change.
export function peopleFor(rec, spec) {
  const adapter = adapterById(spec?.peopleAdapter || 'people-treg-shaped');
  if (!adapter || !adapter.configured) {
    return (spec?.roles || []).map((role) => ({
      role, status: 'missing', name: 'missing', email: 'missing', mobile: 'missing', provider: null,
    }));
  }
  // No configured people adapter exists in this pass; reaching this
  // branch means a future adapter was registered without an engine
  // implementation, which must fail loudly rather than fabricate.
  throw new Error(`people adapter ${adapter.id} is marked configured but has no engine implementation`);
}

// --------------------------------------------------------------- pipeline
// Normalize one raw provider business item (DataForSEO Maps shape) into
// the engine's record shape. Absent fields stay null/'' — never filled.
export function normalizeBusiness(item) {
  if (!item) return null;
  const rating = item.rating && typeof item.rating === 'object' ? item.rating : null;
  return {
    name: String(item.title || item.name || '').trim(),
    phone: String(item.phone || '').trim(),
    website: String(item.website || item.url || '').trim(),
    domain: String(item.domain || '').trim(),
    address: String(item.address || '').trim(),
    rating: rating ? (rating.value ?? null) : (item.rating ?? null),
    reviews: rating ? (rating.votes_count ?? null) : (item.reviews ?? null),
    placeId: String(item.place_id || item.placeId || '').trim(),
    category: String(item.category || '').trim(),
  };
}

// Run one campaign. fetchBusinesses({ spec, page }) is injected (the
// live adapter in src/lead-builder/dataforseo.js, a stub in tests) and
// returns { businesses: [rawItems], costMicro, hasMore } — costMicro is
// what the call actually cost (the catalog estimate when the provider
// does not report one). lookupCrm(record) is injected and resolves true
// when the business already exists in the project's CRM.
export async function runPipeline({ spec, fetchBusinesses, lookupCrm = async () => false }) {
  const quote = quoteRun(spec);
  const ledger = createLedger(spec.capMicro);
  const records = [];
  const seen = new Set();
  let fetched = 0, dupesInRun = 0, dupesCrm = 0, stoppedReason = 'exhausted', page = 0;
  while (true) {
    const biz = adapterById(spec.businessAdapter);
    const nextCost = biz ? biz.unitPriceMicro : 0;
    if (ledger.spentMicro + nextCost > ledger.capMicro) { stoppedReason = 'cap'; break; }
    const res = await fetchBusinesses({ spec, page });
    page++;
    const items = Array.isArray(res?.businesses) ? res.businesses : [];
    const costMicro = res?.costMicro != null ? Math.round(Number(res.costMicro)) : nextCost;
    if (!ledger.charge(costMicro, `${spec.businessAdapter} page ${page}`)) { stoppedReason = 'cap'; break; }
    const perRecord = items.length ? Math.floor(costMicro / items.length) : 0;
    for (const raw of items) {
      fetched++;
      const rec = normalizeBusiness(raw);
      if (!rec || !rec.name) continue;
      const key = dedupeKey(rec);
      if (seen.has(key)) { dupesInRun++; continue; }
      seen.add(key);
      const inCrm = await lookupCrm(rec);
      const { segmentKey, tags } = segmentRecord(rec, spec);
      const record = {
        ...rec,
        segmentKey,
        tags,
        people: peopleFor(rec, spec),
        dedupeKey: key,
        dedupeStatus: inCrm ? 'crm-existing' : 'new',
        costMicro: perRecord,
        outreachReady: false,
      };
      if (inCrm) dupesCrm++;
      records.push(record);
      if (records.length >= spec.limit) { stoppedReason = 'limit'; break; }
    }
    if (stoppedReason === 'limit' || !res?.hasMore) { if (stoppedReason !== 'limit') stoppedReason = 'exhausted'; break; }
  }
  return {
    quote,
    ledger: { capMicro: ledger.capMicro, spentMicro: ledger.spentMicro, entries: ledger.entries },
    records,
    pushable: records.filter((r) => r.dedupeStatus === 'new'),
    fetched, dupesInRun, dupesCrm, stoppedReason,
  };
}

// Segment summary for display: counts per segment key, pitch segment
// (no-website) first.
export function segmentSummary(records) {
  const counts = new Map();
  for (const r of records || []) counts.set(r.segmentKey, (counts.get(r.segmentKey) || 0) + 1);
  return [...counts.entries()]
    .map(([segmentKey, count]) => ({ segmentKey, count }))
    .sort((a, b) => (b.segmentKey.startsWith('no-website') - a.segmentKey.startsWith('no-website')) || b.count - a.count);
}
