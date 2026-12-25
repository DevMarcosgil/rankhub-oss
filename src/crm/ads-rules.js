// Pure rules for ad reporting and bulk SMS batches (GHL parity wave 2, lane 18). No database, no clock, no network.
// Used by src/crm/ads.js, src/crm/bulk-sms.js and src/integrations/ads-insights.js.

export class RuleError extends Error { constructor(statusCode, message) { super(message); this.statusCode = statusCode; this.crm = true; } }
const fail = (status, message) => { throw new RuleError(status, message); };

// ---------- settings ----------
export const PROVIDERS = ['google', 'meta'];
export const PROVIDER_LABEL = { google: 'Google Ads', meta: 'Meta Ads' };
export function normalizeAdSettings(input, existing = null) {
  const has = (k) => input[k] !== undefined;
  let google = has('google_customer_id') ? String(input.google_customer_id ?? '').replace(/[-\s]/g, '') : (existing?.google_customer_id ?? '');
  if (google && !/^\d{10}$/.test(google)) fail(400, 'A Google Ads customer id is 10 digits, like 123-456-7890');
  let meta = has('meta_account_id') ? String(input.meta_account_id ?? '').trim().replace(/^act_/i, '') : (existing?.meta_account_id ?? '');
  if (meta && !/^\d{5,20}$/.test(meta)) fail(400, 'A Meta ad account id is digits only (the number after act_)');
  const utm = has('utm_template') ? String(input.utm_template ?? '').trim() : (existing?.utm_template ?? '');
  if (utm) {
    if (utm.length > 500 || !/^[A-Za-z0-9_.{}%=&+-]+$/.test(utm)) fail(400, 'The tracking template may hold letters, digits, = & { } . _ - + % and no spaces');
    if (!/(^|&)utm_campaign=/.test(utm)) fail(400, 'The tracking template needs utm_campaign=... so a lead can be matched to its campaign');
  }
  return { google_customer_id: google, meta_account_id: meta, utm_template: utm };
}
// The full landing-page address with the template appended, for pasting into an ad.
export function trackedUrl(url, template) {
  let u;
  try { u = new URL(String(url)); } catch { fail(400, 'Enter the full page address, starting with https://'); }
  if (u.protocol !== 'https:') fail(400, 'Enter the full page address, starting with https://');
  if (!template) fail(400, 'Save a tracking template first');
  return `${u.origin}${u.pathname}${u.search ? `${u.search}&` : '?'}${template}${u.hash}`;
}

// ---------- provider replies -> rows { campaign_id, campaign, day, spend_cents, impressions, clicks, conversions } ----------
const LEAD_ACTIONS = new Set(['lead', 'onsite_conversion.lead_grouped', 'offsite_conversion.fb_pixel_lead', 'omni_lead']);
const cents = (dollars) => Math.round(Number(dollars) * 100);
export function metaRows(json) {
  const out = [];
  for (const r of json?.data || []) {
    if (!r.campaign_id || !/^\d{4}-\d{2}-\d{2}$/.test(String(r.date_start))) continue;
    const conv = (r.actions || []).filter((a) => LEAD_ACTIONS.has(a.action_type)).reduce((t, a) => t + Number(a.value || 0), 0);
    out.push({ campaign_id: String(r.campaign_id), campaign: String(r.campaign_name || r.campaign_id).slice(0, 190), day: r.date_start, spend_cents: cents(r.spend || 0), impressions: Number(r.impressions || 0), clicks: Number(r.clicks || 0), conversions: Math.round(conv * 100) / 100 });
  }
  return out;
}
export function googleRows(json) {
  const out = [];
  for (const batch of Array.isArray(json) ? json : [json]) for (const r of batch?.results || []) {
    const c = r.campaign || {}; const m = r.metrics || {}; const day = r.segments?.date;
    if (!c.id || !/^\d{4}-\d{2}-\d{2}$/.test(String(day))) continue;
    out.push({ campaign_id: String(c.id), campaign: String(c.name || c.id).slice(0, 190), day, spend_cents: Math.round(Number(m.costMicros || 0) / 10000), impressions: Number(m.impressions || 0), clicks: Number(m.clicks || 0), conversions: Math.round(Number(m.conversions || 0) * 100) / 100 });
  }
  return out;
}

// ---------- report ----------
export const COLUMNS = [
  ['campaign', 'Campaign'], ['spend', 'Spend'], ['impressions', 'Impressions'], ['clicks', 'Clicks'], ['ctr', 'CTR'], ['cpc', 'Avg. CPC'], ['conversions', 'Conversions'], ['leads', 'Leads here'], ['cpl', 'Cost per lead'],
];
export const DEFAULT_COLUMNS = ['campaign', 'spend', 'impressions', 'clicks', 'ctr', 'conversions', 'leads', 'cpl'];
export function pickColumns(v) {
  const want = (Array.isArray(v) ? v : String(v ?? '').split(',')).map((x) => String(x).trim()).filter(Boolean);
  const keys = COLUMNS.map(([k]) => k);
  const out = want.filter((k, i) => keys.includes(k) && want.indexOf(k) === i);
  if (!out.includes('campaign')) out.unshift('campaign');
  return out.length > 1 ? out : DEFAULT_COLUMNS.slice();
}
const pct1 = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);
// rows: daily stat rows; leads: Map(lowercased campaign name -> leads who arrived with that utm_campaign). Nothing is guessed:
// a ratio over zero is null, never 0 or a made-up number.
export function aggregate(rows, leads = new Map()) {
  const by = new Map();
  for (const r of rows) {
    const k = String(r.campaign_id);
    if (!by.has(k)) by.set(k, { campaign_id: k, campaign: r.campaign, spend_cents: 0, impressions: 0, clicks: 0, conversions: 0 });
    const a = by.get(k); a.spend_cents += Number(r.spend_cents); a.impressions += Number(r.impressions); a.clicks += Number(r.clicks); a.conversions += Number(r.conversions);
    a.campaign = r.campaign || a.campaign;
  }
  const list = [...by.values()].map((a) => {
    const l = leads.get(String(a.campaign).toLowerCase()) || 0;
    return { ...a, conversions: Math.round(a.conversions * 100) / 100, ctr: pct1(a.clicks, a.impressions), cpc_cents: a.clicks > 0 ? Math.round(a.spend_cents / a.clicks) : null, leads: l, cpl_cents: l > 0 ? Math.round(a.spend_cents / l) : null };
  }).sort((x, y) => y.spend_cents - x.spend_cents || x.campaign.localeCompare(y.campaign));
  const t = list.reduce((s, a) => ({ spend_cents: s.spend_cents + a.spend_cents, impressions: s.impressions + a.impressions, clicks: s.clicks + a.clicks, conversions: s.conversions + a.conversions, leads: s.leads + a.leads }), { spend_cents: 0, impressions: 0, clicks: 0, conversions: 0, leads: 0 });
  return { rows: list, totals: { ...t, conversions: Math.round(t.conversions * 100) / 100, ctr: pct1(t.clicks, t.impressions), cpc_cents: t.clicks > 0 ? Math.round(t.spend_cents / t.clicks) : null, cpl_cents: t.leads > 0 ? Math.round(t.spend_cents / t.leads) : null } };
}
export function paginate(rows, page, size = 25) {
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const p = Math.min(Math.max(Number(page) || 1, 1), pages);
  return { page: p, pages, total: rows.length, rows: rows.slice((p - 1) * size, p * size) };
}
export const RANGES = { '7d': 7, '30d': 30, '90d': 90 };
export const rangeOf = (v) => (RANGES[v] ? v : '30d');

// ---------- bulk SMS ----------
export function normalizeRun(input) {
  const name = String(input.name ?? '').replace(/\s+/g, ' ').trim();
  if (!name || name.length > 120) fail(400, 'Name the batch (up to 120 characters)');
  const body = String(input.body ?? '').trim();
  if (!body) fail(400, 'Write the text to send');
  if (body.length > 1000) fail(400, 'A text can be up to 1000 characters');
  const num = (v, lo, hi, label, d) => { const n = v === undefined || v === '' ? d : Number(v); if (!Number.isInteger(n) || n < lo || n > hi) fail(400, `${label} must be a whole number from ${lo} to ${hi}`); return n; };
  return { name, body, batch_size: num(input.batch_size, 1, 200, 'Texts per batch', 50), interval_minutes: num(input.interval_minutes, 5, 1440, 'Minutes between batches', 15) };
}
// When each of `count` recipients is due: batch 0 at startMs, batch 1 interval later, and so on.
export function dueTimes(count, startMs, batch, intervalMin) {
  return Array.from({ length: count }, (_, i) => startMs + Math.floor(i / batch) * intervalMin * 60000);
}
export const MAX_RUN_RECIPIENTS = 2000;
