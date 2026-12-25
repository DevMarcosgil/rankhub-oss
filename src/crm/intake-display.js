// How a public-intake lead's free text is shown. The values are stored as the visitor sent them
// (percent-decoding already happened). Every HTML view prints them with the template's <%= escape.
// This module only picks the fields and builds the plain strings. It does not mark any string safe.
import { q } from '../db.js';
import { ATTRIBUTION_KEYS } from './public-intake.js';
import { attributionOf } from './store.js';

export const FIELD_LABELS = {
  soi_gclid: 'Google click id',
  soi_gbraid: 'Google app click id',
  soi_wbraid: 'Google web click id',
  soi_utm_source: 'UTM source',
  soi_utm_medium: 'UTM medium',
  soi_utm_campaign: 'UTM campaign',
  soi_utm_term: 'UTM term',
  soi_utm_content: 'UTM content',
  soi_landing_page: 'Landing page',
  soi_first_touch_at: 'First touch',
  soi_click_ts: 'Click time',
  soi_referrer: 'Referrer',
  soi_site_key: 'Site key',
};

// Display keys the tests and templates use for the two fields QA named.
const DISPLAY_KEY = {
  soi_utm_source: 'utm_source',
  soi_referrer: 'referrer',
};

export function parseAttribution(raw) {
  if (raw == null || raw === '') return {};
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// Plain strings, in catalog order. The caller prints .value with <%= so a '<' stays text.
export function attributionFields(raw) {
  const obj = parseAttribution(raw);
  const out = [];
  for (const key of ATTRIBUTION_KEYS) {
    if (obj[key] == null || String(obj[key]) === '') continue;
    out.push({ key: DISPLAY_KEY[key] || key, label: FIELD_LABELS[key] || key, value: String(obj[key]) });
  }
  return out;
}

// Referrer and landing page are printed as text. If a later view turns either into a link,
// only an http or https URL may be used. javascript:, data:, and a URL with user:pass@ stay unlinked.
export function httpLink(value) {
  const s = String(value ?? '').trim();
  if (!s) return null;
  let url;
  try { url = new URL(s); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  return url.href;
}

const CLICK_IDS = ['soi_gclid', 'soi_gbraid', 'soi_wbraid'];

// Same cleaner the native website form uses (lowercase, length cap, referrer reduced to its host).
// A Google click id with no UTM source is google / cpc. A row with nothing left is labelled later.
export function intakeChannelFields(raw) {
  const obj = parseAttribution(raw);
  const clean = attributionOf({
    utm_source: obj.soi_utm_source,
    utm_medium: obj.soi_utm_medium,
    utm_campaign: obj.soi_utm_campaign,
    referrer: obj.soi_referrer,
  });
  const click = CLICK_IDS.some((key) => String(obj[key] ?? '').trim());
  if (!clean.utm_source && click) {
    clean.utm_source = 'google';
    clean.utm_medium = 'cpc';
  }
  return clean;
}

// Shape a public-intake row like a crm_submissions touch so attribution() can count it.
export function intakeAsTouches(rows) {
  return (rows || []).map((row) => {
    const clean = intakeChannelFields(row.attribution);
    if (!clean.utm_source && !clean.referrer_host) clean.utm_source = 'website form';
    return { contact_id: Number(row.contact_id), id: Number(row.id), created_at: row.created_at, touch_source: 'website', ...clean };
  });
}

// First and latest follow time. On a tie, a native form submission comes before a website lead.
// Ids are compared only inside one source: the two tables number their rows separately, so a website id and a
// native id are not an order. A row with no touch_source is treated as native. Rows with no timestamp sort the same way.
export function sortTouches(rows) {
  const time = (row) => {
    if (row?.created_at == null || row.created_at === '') return null;
    const t = row.created_at instanceof Date ? row.created_at.getTime() : Date.parse(row.created_at);
    return Number.isFinite(t) ? t : null;
  };
  const rank = (row) => (row?.touch_source === 'website' ? 1 : 0);
  return [...(rows || [])].sort((a, b) => {
    const ta = time(a); const tb = time(b);
    if (ta != null && tb != null && ta !== tb) return ta - tb;
    if (ta != null && tb == null) return -1;
    if (ta == null && tb != null) return 1;
    const ra = rank(a); const rb = rank(b);
    if (ra !== rb) return ra - rb;
    return Number(a.id) - Number(b.id);
  });
}

export async function attributionByOpportunity(scope, ids) {
  const clean = [...new Set((ids || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
  const map = new Map();
  if (!clean.length) return map;
  const rows = await q(`SELECT opportunity_id, attribution FROM public_intake_leads WHERE workspace_id=? AND project_id=? AND dry_run=0 AND opportunity_id IN (${clean.map(() => '?').join(',')}) ORDER BY id`, [scope.workspaceId, scope.projectId, ...clean]);
  for (const row of rows) map.set(Number(row.opportunity_id), attributionFields(row.attribution));
  return map;
}

export async function attributionForContact(scope, contactId) {
  const id = Number(contactId);
  if (!Number.isSafeInteger(id) || id <= 0) return [];
  const rows = await q('SELECT attribution FROM public_intake_leads WHERE workspace_id=? AND project_id=? AND contact_id=? AND dry_run=0 ORDER BY id DESC LIMIT 5', [scope.workspaceId, scope.projectId, id]);
  return rows.map((row) => attributionFields(row.attribution)).filter((fields) => fields.length);
}
