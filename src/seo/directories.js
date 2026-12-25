// Directory Tracker catalog + tracker logic (pure; the DB layer is src/directories/store.js and the
// page is src/tools/directory-tracker.js).
//
// The catalog builds on the citation catalog (src/seo/citations.js, 78 sources — the single source
// for Local > Listings) and enriches each entry with a tracker category. It then merges in the
// verified link-gap targets from the 2026-11-30 Acme Roofing deep run
// (~/workspace/your_files/crr-full-gambit-2026-11-30.md §4.3): 17 directories that link to CRR's
// competitors but not to CRR. 3 of the 17 (yellowpages.com, bbb.org, chamberofcommerce.com) are
// already in the 78; the other 14 are appended here — NOT in citations.js, whose count is pinned.
//
// Field honesty: name/domain/signup/tier/cost/address come from the citation catalog where the
// entry already existed. The 14 gap targets carry only what the deep run verified (they exist,
// competitors are listed there) — cost, address and account needs are null (unknown), never
// guessed. accountRequired is null across the catalog today: no source in either set documents
// it, so the field stays empty until a listing is actually worked and the fact is known.

import { CITATION_SOURCES } from './citations.js';

export const DIRECTORY_CATEGORIES = ['general', 'roofing-specific', 'local', 'review platform'];

// Category per citation-catalog domain where it is not 'general'. Map/data feeds and the GBP are
// 'local'; review-first sites are 'review platform'; manufacturer/trade locators are
// 'roofing-specific'. Everything unlisted stays 'general'.
const CATEGORY_BY_DOMAIN = {
  'google.com': 'local',
  'bingplaces.com': 'local',
  'apple.com': 'local',
  'foursquare.com': 'local',
  'mapquest.com': 'local',
  'openstreetmap.org': 'local',
  'here.com': 'local',
  'tomtom.com': 'local',
  'waze.com': 'local',
  'chamberofcommerce.com': 'local',
  'kychamber.com': 'local',
  'yelp.com': 'review platform',
  'bbb.org': 'review platform',
  'birdeye.com': 'review platform',
  'trustpilot.com': 'review platform',
  'sitejabber.com': 'review platform',
  'consumeraffairs.com': 'review platform',
  'gaf.com': 'roofing-specific',
  'owenscorning.com': 'roofing-specific',
  'certainteed.com': 'roofing-specific',
  'iko.com': 'roofing-specific',
  'nrca.net': 'roofing-specific',
  'rooferscoffeeshop.com': 'roofing-specific',
};

// The 17 verified link-gap targets (deep run §4.3, ranked there by authority then competitors
// linked). competitors = how many of the four tracked competitors are listed/linked there.
export const VERIFIED_TARGETS = [
  { domain: 'therooferlist.com', competitors: 3 },
  { domain: 'roofingcontractordirectory.com', competitors: 2 },
  { domain: 'servicequoteai.com', competitors: 2 },
  { domain: 'realreviews.org', competitors: 2 },
  { domain: 'united-local.com', competitors: 2 },
  { domain: 'reviewsonmywebsite.com', competitors: 2 },
  { domain: 'yellowpages.com', competitors: 4 },
  { domain: 'localbizzz.com', competitors: 4 },
  { domain: 'bbb.org', competitors: 3 },
  { domain: 'roofing-company-nearme.com', competitors: 3 },
  { domain: 'roofingproservices.org', competitors: 3 },
  { domain: 'findroofingcompanies.com', competitors: 2 },
  { domain: 'vettedroof.com', competitors: 2 },
  { domain: 'findlocalexperts.com', competitors: 2 },
  { domain: 'localrepairsnow.com', competitors: 2 },
  { domain: 'bestremodel.com', competitors: 2 },
  { domain: 'chamberofcommerce.com', competitors: 2 },
];
const targetByDomain = new Map(VERIFIED_TARGETS.map((t) => [t.domain, t]));

// The 14 gap targets missing from the citation catalog. Same record shape as CITATION_SOURCES
// plus a category; signup is the site's home page (the claim entry point was not verified beyond
// the site itself), tier 3 (trade / long tail), cost + address unknown (null).
const G = (domain, name, category) => ({ domain, name, signup: `https://${domain}/`, tier: 3, cost: null, address: null, checkVia: 'serp', category });
export const GAP_DIRECTORY_SOURCES = [
  G('therooferlist.com', 'The Roofer List', 'roofing-specific'),
  G('roofingcontractordirectory.com', 'Roofing Contractor Directory', 'roofing-specific'),
  G('roofing-company-nearme.com', 'Roofing Company Near Me', 'roofing-specific'),
  G('roofingproservices.org', 'Roofing Pro Services', 'roofing-specific'),
  G('findroofingcompanies.com', 'Find Roofing Companies', 'roofing-specific'),
  G('vettedroof.com', 'Vetted Roof', 'roofing-specific'),
  G('realreviews.org', 'Real Reviews', 'review platform'),
  G('reviewsonmywebsite.com', 'Reviews On My Website', 'review platform'),
  G('united-local.com', 'United Local', 'local'),
  G('localbizzz.com', 'LocalBizzz', 'local'),
  G('findlocalexperts.com', 'Find Local Experts', 'local'),
  G('localrepairsnow.com', 'Local Repairs Now', 'local'),
  G('servicequoteai.com', 'ServiceQuote AI', 'general'),
  G('bestremodel.com', 'Best Remodel', 'general'),
];

const enrich = (s) => {
  const t = targetByDomain.get(s.domain);
  return {
    domain: s.domain,
    name: s.name,
    url: `https://${s.domain}/`,
    signup: s.signup,
    tier: s.tier,
    category: s.category || CATEGORY_BY_DOMAIN[s.domain] || 'general',
    cost: s.cost ?? null, // free | freemium | paid | null (unknown)
    address: s.address ?? null, // required | hideable | none | null (unknown)
    accountRequired: null, // undocumented in both source sets — see the header note
    verifiedTarget: !!t,
    competitorsLinked: t ? t.competitors : null,
  };
};

// The full tracker catalog: the 78 citation sources enriched, plus the 14 gap targets, deduped
// by domain (a gap target already in the citation catalog keeps the catalog's richer record).
export const DIRECTORY_CATALOG = (() => {
  const seen = new Set();
  const out = [];
  for (const s of [...CITATION_SOURCES, ...GAP_DIRECTORY_SOURCES]) {
    if (seen.has(s.domain)) continue;
    seen.add(s.domain);
    out.push(enrich(s));
  }
  return out;
})();

const catalogByDomain = new Map(DIRECTORY_CATALOG.map((e) => [e.domain, e]));
export const directoryEntry = (domain) => catalogByDomain.get(String(domain || '').replace(/^www\./, '')) || null;

// searchCatalog(entries, { q, category, cost, tier, status, targetsOnly }) -> filtered entries.
// entries are catalog rows, usually merged with tracker state (mergeCatalog): status filtering
// reads the tracker status, where an untracked entry counts as 'not_started'.
export function searchCatalog(entries, { q = '', category = '', cost = '', tier = '', status = '', targetsOnly = false } = {}) {
  const needle = String(q || '').trim().toLowerCase();
  return (entries || []).filter((e) => {
    if (targetsOnly && !e.verifiedTarget) return false;
    if (category && e.category !== category) return false;
    if (cost && e.cost !== cost) return false;
    if (tier !== '' && tier != null && Number(e.tier) !== Number(tier)) return false;
    if (status && (e.status || 'not_started') !== status) return false;
    if (needle && !`${e.name} ${e.domain}`.toLowerCase().includes(needle)) return false;
    return true;
  });
}

// ---------- tracker state ----------

export const TRACKER_STATUSES = ['not_started', 'prepared', 'filled', 'submitted', 'live', 'blocked', 'rejected'];
export const TRACKER_STATUS_LABELS = { not_started: 'Not started', prepared: 'Prepared', filled: 'Filled', submitted: 'Submitted', live: 'Live', blocked: 'Blocked', rejected: 'Rejected' };

// Allowed status moves. Forward along not_started -> filled -> submitted -> live (skipping a
// step is fine: a listing can be filled and submitted in one sitting, or already be live when
// first tracked). Backwards one step to correct a mistake. 'blocked' is reachable from anywhere
// and exits to anywhere (it is a marker, not a stage). 'live' never falls back to 'submitted' or
// 'not_started' silently — a pulled listing goes to 'blocked' (with the reason) or back to
// 'filled' to be reworked.
// The Citations tool (migration 814) adds two stages the AEO citation workflow runs on:
// 'prepared' — the listing copy packet is ready but nothing has been worked at the target yet
// (a gate is still open: an account password, an approval card, a browser run) — sits beside
// 'filled' (the form at the target is filled) and moves the same way; and 'rejected' — the
// target declined the listing. A rejection is reworked (back to prepared/filled), never jumped
// straight to live, and a live listing is never silently 'rejected' — it is pulled via Blocked.
export const TRACKER_TRANSITIONS = {
  not_started: ['prepared', 'filled', 'submitted', 'live', 'blocked'],
  prepared: ['not_started', 'filled', 'submitted', 'live', 'blocked', 'rejected'],
  filled: ['prepared', 'not_started', 'submitted', 'live', 'blocked', 'rejected'],
  submitted: ['filled', 'live', 'blocked', 'rejected'],
  live: ['filled', 'blocked'],
  blocked: ['not_started', 'prepared', 'filled', 'submitted', 'live', 'rejected'],
  rejected: ['not_started', 'prepared', 'filled', 'blocked'],
};
export function canTransition(from, to) {
  if (!TRACKER_STATUSES.includes(from) || !TRACKER_STATUSES.includes(to) || from === to) return false;
  return (TRACKER_TRANSITIONS[from] || []).includes(to);
}

// ---------- citation targets (migration 814) ----------

// What kind of citation target a row is. Catalog rows derive it from their category (a review
// platform is a 'review' target; everything else in the catalog is a 'directory'); custom
// targets — the niche indexes and directories a workflow adds itself — store it on the row.
export const CITATION_TYPES = ['directory', 'index', 'review', 'listing'];
export const CITATION_TYPE_LABELS = { directory: 'Directory', index: 'Index', review: 'Review', listing: 'Listing' };
export function typeForCatalogEntry(entry) {
  return entry?.category === 'review platform' ? 'review' : 'directory';
}

// validateCitationTarget({ name, url, type }) -> { ok, errors, value }
// A custom target needs a name and an http(s) URL on its own host; the domain is derived from
// the URL (www stripped, the same rule the catalog uses) and becomes the row's key. The type
// defaults to 'directory', the common case.
export function validateCitationTarget(input = {}) {
  const errors = [];
  const name = String(input.name || '').trim().slice(0, 191);
  if (!name) errors.push('A citation target needs a name.');
  let url = null; let domain = null;
  try {
    const u = new URL(String(input.url || '').trim());
    if (!/^https?:$/.test(u.protocol)) throw new Error('protocol');
    url = u.toString();
    domain = u.hostname.replace(/^www\./, '');
  } catch { errors.push('The target URL must be a full http(s) URL.'); }
  const type = String(input.type || 'directory').trim();
  if (!CITATION_TYPES.includes(type)) errors.push(`Unknown target type "${type}" — use ${CITATION_TYPES.join(', ')}.`);
  return { ok: !errors.length, errors, value: errors.length ? null : { name, domain, url, type } };
}

// The synthesized catalog-shaped entry for a tracker row whose domain is not in the catalog
// (a custom target). Fields the catalog would document stay null (unknown, never guessed);
// the row itself carries name, target URL and type.
function customEntry(r) {
  return {
    domain: r.domain,
    name: r.display_name || r.domain,
    url: r.target_url || `https://${r.domain}/`,
    signup: r.target_url || `https://${r.domain}/`,
    tier: 3,
    category: 'general',
    cost: null,
    address: null,
    accountRequired: null,
    verifiedTarget: false,
    competitorsLinked: null,
    custom: true,
  };
}

// mergeCatalog(catalog, trackerRows) -> every catalog entry with its tracker state merged in,
// PLUS one synthesized entry per tracker row whose domain is not in the catalog (custom
// citation targets, migration 814). trackerRows: directory_tracker rows ({ domain, status,
// listing_url, blocked_reason, notes, status_at, updated_at, display_name, target_url,
// target_type, copy_packet, submitted_at }). Untracked entries get status 'not_started' and
// tracked:false. Order: verified targets first, then tier, then name — the work list reads
// top-down.
export function mergeCatalog(catalog, trackerRows) {
  const byDomain = new Map((trackerRows || []).map((r) => [r.domain, r]));
  const merged = (catalog || []).map((e) => {
    const r = byDomain.get(e.domain);
    byDomain.delete(e.domain);
    return {
      ...e,
      custom: false,
      targetType: r?.target_type || typeForCatalogEntry(e),
      copyPacket: r?.copy_packet || '',
      submittedAt: r?.submitted_at || null,
      tracked: !!r,
      status: r?.status || 'not_started',
      listingUrl: r?.listing_url || null,
      blockedReason: r?.blocked_reason || null,
      notes: r?.notes || '',
      statusAt: r?.status_at || null,
      updatedAt: r?.updated_at || null,
    };
  });
  for (const r of byDomain.values()) {
    merged.push({
      ...customEntry(r),
      targetType: r.target_type || 'directory',
      copyPacket: r.copy_packet || '',
      submittedAt: r.submitted_at || null,
      tracked: true,
      status: r.status || 'not_started',
      listingUrl: r.listing_url || null,
      blockedReason: r.blocked_reason || null,
      notes: r.notes || '',
      statusAt: r.status_at || null,
      updatedAt: r.updated_at || null,
    });
  }
  return merged.sort((a, b) => Number(b.verifiedTarget) - Number(a.verifiedTarget) || a.tier - b.tier || a.name.localeCompare(b.name));
}

// trackerCounts(merged) -> counts over TRACKED entries only. pending = tracked but not started.
export function trackerCounts(merged) {
  const counts = { tracked: 0, live: 0, submitted: 0, filled: 0, prepared: 0, pending: 0, blocked: 0, rejected: 0 };
  for (const e of merged || []) {
    if (!e.tracked) continue;
    counts.tracked += 1;
    if (e.status === 'live') counts.live += 1;
    else if (e.status === 'submitted') counts.submitted += 1;
    else if (e.status === 'filled') counts.filled += 1;
    else if (e.status === 'prepared') counts.prepared += 1;
    else if (e.status === 'blocked') counts.blocked += 1;
    else if (e.status === 'rejected') counts.rejected += 1;
    else counts.pending += 1;
  }
  return counts;
}

// citationPacketText(entry) -> the plain-text export of one target: its identity, its state,
// and the copy packet verbatim — the block a person pastes into the target's form, or files
// with the run's records. Dates render as YYYY-MM-DD.
export function citationPacketText(e) {
  const date = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);
  const lines = [
    `${e.name} (${e.domain})`,
    `Target: ${e.url}`,
    `Type: ${CITATION_TYPE_LABELS[e.targetType] || e.targetType || 'Directory'} · Status: ${TRACKER_STATUS_LABELS[e.status] || e.status}`,
  ];
  if (e.submittedAt) lines.push(`Submitted: ${date(e.submittedAt)}`);
  if (e.listingUrl) lines.push(`Listing: ${e.listingUrl}`);
  if (e.blockedReason) lines.push(`Blocked: ${e.blockedReason}`);
  if (e.notes) lines.push(`Notes: ${e.notes}`);
  lines.push('', '--- Copy packet ---', e.copyPacket || '(no packet recorded)');
  return lines.join('\n');
}

// A listing URL must be an http(s) URL on the directory's own domain (same rule as the saved
// URLs in Local > Listings): a listing on yelp.com lives on yelp.com.
export function listingUrlOk(domain, url) {
  try {
    const u = new URL(String(url || '').trim());
    if (!/^https?:$/.test(u.protocol)) return false;
    const host = u.hostname.replace(/^www\./, '');
    return host === domain || host.endsWith(`.${domain}`);
  } catch { return false; }
}

// validateTrackerUpdate(entry, current, patch) -> { ok, errors, value }
//   entry: the catalog entry (for the domain rule) — a bare { domain } suffices for a custom
//   target; current: the existing tracker row or null;
//   patch: { status?, listingUrl?, blockedReason?, notes?, targetType?, copyPacket?,
//   submittedAt? } (absent keys keep the current value).
// Rules: a status move must be allowed by TRACKER_TRANSITIONS (a same-status patch is a
// metadata-only edit and is fine); 'blocked' needs a reason; 'live' needs a listing URL on the
// directory's domain; a target type must be one of CITATION_TYPES; a submitted date must parse.
export function validateTrackerUpdate(entry, current, patch = {}) {
  const errors = [];
  const cur = {
    status: current?.status || 'not_started',
    listingUrl: current?.listing_url ?? current?.listingUrl ?? null,
    blockedReason: current?.blocked_reason ?? current?.blockedReason ?? null,
    notes: current?.notes || '',
    targetType: current?.target_type ?? current?.targetType ?? null,
    copyPacket: current?.copy_packet ?? current?.copyPacket ?? '',
    submittedAt: current?.submitted_at ?? current?.submittedAt ?? null,
  };
  const value = { ...cur };
  if (patch.status !== undefined) {
    if (!TRACKER_STATUSES.includes(patch.status)) errors.push(`Unknown status "${patch.status}".`);
    else if (patch.status !== cur.status && !canTransition(cur.status, patch.status)) errors.push(`Cannot move from ${TRACKER_STATUS_LABELS[cur.status]} to ${TRACKER_STATUS_LABELS[patch.status]} — mark it Blocked (with the reason) or move it one stage at a time.`);
    else value.status = patch.status;
  }
  if (patch.listingUrl !== undefined) value.listingUrl = String(patch.listingUrl || '').trim() || null;
  if (patch.blockedReason !== undefined) value.blockedReason = String(patch.blockedReason || '').trim() || null;
  if (patch.notes !== undefined) value.notes = String(patch.notes || '').slice(0, 2000);
  if (patch.targetType !== undefined) {
    const t = String(patch.targetType || '').trim();
    if (t && !CITATION_TYPES.includes(t)) errors.push(`Unknown target type "${t}" — use ${CITATION_TYPES.join(', ')}.`);
    else value.targetType = t || null;
  }
  if (patch.copyPacket !== undefined) value.copyPacket = String(patch.copyPacket || '').slice(0, 20000);
  if (patch.submittedAt !== undefined) {
    const s = String(patch.submittedAt || '').trim();
    if (!s) value.submittedAt = null;
    else if (!/^\d{4}-\d{2}-\d{2}/.test(s) || Number.isNaN(Date.parse(s))) errors.push(`"${s}" is not a valid submitted date (use YYYY-MM-DD).`);
    else value.submittedAt = s;
  }
  if (value.listingUrl && entry && !listingUrlOk(entry.domain, value.listingUrl)) errors.push(`That URL is not on ${entry.domain}.`);
  if (value.status === 'blocked' && !value.blockedReason) errors.push('A blocked listing needs the reason (it is what the next person reads first).');
  if (value.status === 'live' && !value.listingUrl) errors.push('A live listing needs its listing URL — it is the proof and the link everyone checks.');
  return { ok: !errors.length, errors, value };
}
