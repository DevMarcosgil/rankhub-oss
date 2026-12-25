// src/leads/tracking.js — Lead Tracking + Attribution (migration 530): the pure half.
// Source classification (from the landing context a public surface actually has: the UTM values
// and the referring site), town classification (the service-area towns named in a free-text
// address or transcript), and the window counting the dashboard shows. No I/O here; the storage
// and the flag gate live in src/leads/store.js, the capture hooks in the surfaces themselves.
//
// The source rule is deliberately small and honest: it only claims what the context proves.
// A Google search visit is google_organic; a Google Maps / "gbp" tagged visit is
// google_business_profile; a visit from a known directory is directory:<domain>; any other
// outside site is referral; no outside context at all is direct; anything tagged but
// unrecognised is other (the raw tag is kept in source_detail, never silently upgraded).

export const SOURCE_KINDS = ['google_organic', 'google_business_profile', 'referral', 'direct', 'phone_receptionist', 'other'];
export const SOURCE_LABELS = {
  google_organic: 'Google (organic search)',
  google_business_profile: 'Google Business Profile',
  referral: 'Referral (another site)',
  direct: 'Direct / unknown landing',
  phone_receptionist: 'AI Receptionist call',
  other: 'Other (tagged)',
};
export const CHANNELS = ['call', 'form', 'text'];
export const STATUSES = ['new', 'contacted', 'booked', 'lost'];
export const STATUS_LABELS = { new: 'New', contacted: 'Contacted', booked: 'Booked', lost: 'Lost' };
export const WINDOWS = [7, 30, 90];

// Directory hosts whose visits are directory traffic, not generic referrals. Matched on the
// registrable tail of the host (yelp.com also matches www.yelp.com and m.yelp.com).
export const DIRECTORY_HOSTS = [
  'yelp.com', 'angi.com', 'homeadvisor.com', 'thumbtack.com', 'houzz.com', 'bbb.org',
  'yellowpages.com', 'yp.com', 'superpages.com', 'dexknows.com', 'manta.com', 'nextdoor.com',
  'mapquest.com', 'foursquare.com', 'chamberofcommerce.com', 'buildzoom.com', 'porch.com',
  'bark.com', 'networx.com', 'expertise.com', 'thisoldhouse.com', 'fixr.com', 'improvenet.com',
  'therooferlist.com', 'roofingcontractordirectory.com', 'theroofingcontractorfinder.com',
  'roofing-company-nearme.com', 'vettedroof.com', 'localbizzz.com', 'findlocalexperts.com',
];

const hostOf = (url) => {
  const s = String(url || '').trim();
  if (!s) return '';
  try { return new URL(s.includes('://') ? s : `https://${s}`).hostname.toLowerCase().replace(/^www\./, ''); }
  catch { return ''; }
};
const directoryOf = (host) => (host ? DIRECTORY_HOSTS.find((d) => host === d || host.endsWith(`.${d}`)) || '' : '');
const isGoogleHost = (host) => /^google\.[a-z.]+$/.test(host) || host === 'maps.google.com' || host.endsWith('.google.com');

// Classify one landing. kind 'receptionist' always wins (the call log is the proof). Returns
// { source, sourceDetail } — sourceDetail keeps the evidence (campaign, referring host, raw tag).
export function classifySource({ referrer = '', utmSource = '', utmMedium = '', utmCampaign = '', kind = '' } = {}) {
  if (kind === 'receptionist') return { source: 'phone_receptionist', sourceDetail: '' };
  const tag = String(utmSource || '').trim().toLowerCase();
  const medium = String(utmMedium || '').trim().toLowerCase();
  const campaign = String(utmCampaign || '').trim().slice(0, 200);
  const detail = (fallback) => campaign || fallback || '';
  if (tag) {
    if (['gbp', 'google_business_profile', 'google-business-profile', 'google_my_business', 'gmb'].includes(tag)) return { source: 'google_business_profile', sourceDetail: detail(tag) };
    const dirTag = /^directory[:/](.+)$/.exec(tag);
    if (dirTag) return { source: `directory:${dirTag[1].replace(/^www\./, '').slice(0, 100)}`, sourceDetail: detail(tag) };
    const tagHost = hostOf(tag);
    if (tagHost && directoryOf(tagHost)) return { source: `directory:${directoryOf(tagHost)}`, sourceDetail: detail(tag) };
    if (tag === 'google') {
      if (medium === 'organic' || medium === '' || medium === '(none)') return { source: 'google_organic', sourceDetail: detail('google') };
      return { source: 'other', sourceDetail: detail(`google / ${medium}`) }; // paid or social Google is not organic
    }
    if (tag === 'referral') return { source: 'referral', sourceDetail: detail(tag) };
    return { source: 'other', sourceDetail: detail(tag) };
  }
  const refHost = hostOf(referrer);
  if (refHost) {
    if (isGoogleHost(refHost)) {
      const maps = /\/maps\b/.test(String(referrer)) || refHost === 'maps.google.com';
      return { source: maps ? 'google_business_profile' : 'google_organic', sourceDetail: detail(refHost) };
    }
    const dir = directoryOf(refHost);
    if (dir) return { source: `directory:${dir}`, sourceDetail: detail(refHost) };
    return { source: 'referral', sourceDetail: detail(refHost) };
  }
  return { source: 'direct', sourceDetail: detail('') };
}

export const sourceLabel = (source) => {
  const s = String(source || '');
  if (s.startsWith('directory:')) return `Directory: ${s.slice('directory:'.length)}`;
  return SOURCE_LABELS[s] || s || 'Direct / unknown landing';
};

// ---------- towns ----------
// The service-area towns (CRR). A free-text address names its own town; a receptionist transcript
// may name several, so the first town in TOWN_PATTERNS order that appears wins. 'Gorge' is the Red
// River Gorge area — its gateway towns and counties classify to it, and it is checked before the
// named towns so "Red River Gorge" can never be read as anything else.
export const TOWNS = ['Richmond', 'Lexington', 'Winchester', 'Berea', 'Irvine', 'Beattyville', 'Gorge', 'other'];
const TOWN_PATTERNS = [
  ['Gorge', /\b(red river gorge|gorge|slade|stanton|natural bridge|campton|powell county|wolfe county|menifee county)\b/i],
  ['Richmond', /\brichmond\b/i],
  ['Lexington', /\blexington\b/i],
  ['Winchester', /\bwinchester\b/i],
  ['Berea', /\bberea\b/i],
  ['Irvine', /\birvine\b/i],
  ['Beattyville', /\bbeattyville\b/i],
];
export function classifyTown(text) {
  const s = String(text || '');
  if (!s) return 'other';
  for (const [town, re] of TOWN_PATTERNS) if (re.test(s)) return town;
  return 'other';
}
export const townLabel = (town) => (town === 'Gorge' ? 'Red River Gorge area' : town === 'other' ? 'Other / not stated' : town);

// ---------- counting ----------
// Rows are lead_events rows (created_at Date or ISO string). Windows are whole days back from now.
export function countLeads(rows, days, now = new Date()) {
  const win = WINDOWS.includes(Number(days)) ? Number(days) : 30;
  const from = new Date(now).getTime() - win * 86400000;
  const inWin = (Array.isArray(rows) ? rows : []).filter((r) => {
    const t = new Date(r.created_at).getTime();
    return Number.isFinite(t) && t >= from && t <= new Date(now).getTime();
  });
  const bucket = (keyOf) => {
    const m = new Map();
    for (const r of inWin) { const k = keyOf(r); m.set(k, (m.get(k) || 0) + 1); }
    return [...m.entries()].map(([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
  };
  return {
    days: win,
    total: inWin.length,
    bySource: bucket((r) => String(r.source || 'direct')),
    byTown: bucket((r) => String(r.town || 'other')),
    byStatus: bucket((r) => String(r.status || 'new')),
    booked: inWin.filter((r) => r.status === 'booked').length,
  };
}

export const validStatus = (s) => STATUSES.includes(String(s || ''));

// Validate + normalise one lead before it is stored. Sources outside the known kinds are only
// accepted in the directory:<name> shape; anything else degrades to 'other' with the raw value
// preserved by the caller in source_detail. Throws on a bad channel (a programmer error, not data).
export function normalizeLead(input = {}) {
  let source = String(input.source || 'direct').trim().slice(0, 120);
  if (!SOURCE_KINDS.includes(source) && !/^directory:[a-z0-9.-]+$/.test(source)) source = 'other';
  const channel = String(input.channel || 'form');
  if (!CHANNELS.includes(channel)) throw new Error(`Unknown lead channel "${channel}".`);
  const town = TOWNS.includes(input.town) ? input.town : classifyTown(input.townText || input.town || '');
  const id = (v) => (v != null && Number(v) > 0 ? Number(v) : null);
  return {
    source,
    sourceDetail: input.sourceDetail != null ? String(input.sourceDetail).slice(0, 255) : (input.source_detail != null ? String(input.source_detail).slice(0, 255) : null),
    town,
    channel,
    contactId: id(input.contactId ?? input.contact_id),
    opportunityId: id(input.opportunityId ?? input.opportunity_id),
    jobId: id(input.jobId ?? input.job_id),
    refType: input.refType || input.ref_type ? String(input.refType || input.ref_type).slice(0, 32) : null,
    refId: id(input.refId ?? input.ref_id),
  };
}

// The pre-tracking baseline for Acme Roofing (project domain acmeroofing.example),
// measured in the 2026-11-30 full-suite run. Clicks are a measurement (Search Console); the
// leads figure is a MODEL (clicks x a typical repair-site visit-to-call rate), labelled as such
// wherever it is shown — the register exists to replace it with a count.
export const CRR_BASELINE = {
  domain: 'acmeroofing.example',
  measuredAt: '2026-11-30',
  googleClicks28d: 21,
  modeledLeadsPerMonth: '1–2',
  note: 'Pre-tracking baseline (Nov 2026 full-suite run): 21 Google clicks in 28 days is measured (Search Console); 1–2 leads/mo is a model from those clicks, not a count. Lead Tracking replaces the model with measured leads.',
};
export const baselineFor = (domain) => (String(domain || '').toLowerCase().replace(/^www\./, '') === CRR_BASELINE.domain ? CRR_BASELINE : null);
