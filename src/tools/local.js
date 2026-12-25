import { priceHint, priceText, showPrices } from '../simple/prices.js';
import { CITATION_SOURCES } from '../seo/citations.js';
import { safeFetch } from '../util/safe-fetch.js';
// Local toolkit (phase D): GBP profile snapshot + our own scored rubric, reviews with
// drafted replies, GBP post drafts, N x N Maps grid rank tracker, NAP listing checker.
// DataForSEO endpoints used (field names from the doc mirror, never guessed):
//   business_data/google/my_business_info/live        profile card (live)
//   business_data/google/reviews/task_post + task_get  reviews (queue only; no live endpoint exists)
//   business_data/google/my_business_updates/task_post + task_get   posts (queue only)
//   business_data/google/questions_and_answers/live    Q&A (live)
//   serp/google/maps/live/advanced                     one call per grid point, search_this_area:false
//   serp/google/organic/live/regular                   NAP checker (directory hits for "<name>" <phone>)
// POST routes are not available to this phase: every form GETs back with ?run=1&action=<name>.
import { registerTool } from './registry.js';
import { getTool } from './registry.js'; // map-rank wrapper (gap G104)
import { activeShare, sharePath, isLiveShare } from '../engines/share-links.js';
import { registerJob, enqueue } from '../jobs.js';
import { queueGridRun, gridJobStatus, newRk, gridDuration } from '../jobs/map_rank_run.js';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { CITY_CENTERS, locationName } from '../data/locations.js';
import { PRICE_ESTIMATE } from '../data/dataforseo.js';
import { resolveGotoUrlsFor, isGotoUrl, exactPageUrl } from '../data/goto-links.js';
import { isConfigured as claudeReady, needsClaude, complete as claudeComplete } from '../integrations/claude.js';
import { prePublishQA } from '../harvest/qa.js';
import { recordGbpSnapshot, changeLog, MONITOR_FIELDS, FIELD_BY_ID } from '../engines/gbp-monitor.js';
import { defaultGridsFor, gridSignature, runSignature, shareOfVoice, velocity, rivalsFromGrids, reviewHint } from '../engines/local-compare.js';

// gotoFetch: the fetch used to resolve Google goto links (undefined = the global fetch); tests replace it.
export const deps = { fetch: (...a) => safeFetch(...a), claude: (args) => claudeComplete(args), gotoFetch: undefined };

const LIVE = 'https://api.dataforseo.com/v3/';

// ---------- shared helpers ----------

// Runs a Claude draft through the same publish gate as the Social poster (channel 'gbp': no phone numbers per
// gbp-bible B1, brand-clean lists, unverified claims). One automatic retry that names the failing rules; a draft
// that still fails is returned with ok:false and is stored flagged, never as a ready-to-post reply.
export async function draftThroughGate({ system, user, maxTokens = 500, postType = 'update', offer = null, project = null }, call = (a) => deps.claude(a)) {
  let out = await call({ system, user, maxTokens });
  let qa = prePublishQA({ channel: 'gbp', profile: 'draft', text: out.text, postType, offer }, project ? { project } : {});
  let retried = false;
  if (!qa.ok) {
    retried = true;
    const why = qa.blocks.map((b) => `${b.id}: ${b.message}`).join(' ');
    const again = await call({ system, user: `${user}

Your previous draft was rejected by the publish gate: ${why}
Write it again without those problems. Return only the text.`, maxTokens });
    out = { ...again, usage: again.usage };
    qa = prePublishQA({ channel: 'gbp', profile: 'draft', text: out.text, postType, offer }, project ? { project } : {});
  }
  return { out, ok: qa.ok, failing: qa.failing, blocks: qa.blocks.map((b) => ({ id: b.id, message: b.message })), warnings: qa.warnings.map((w) => ({ id: w.id, message: w.message })), retried };
}

function parseJson(v) {
  if (v == null) return null;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return null; }
}

export function normalizePhone(s) {
  const d = String(s || '').replace(/\D/g, '');
  return d.length > 10 ? d.slice(-10) : d;
}

export function normalizeName(s) {
  return String(s || '').toLowerCase().replace(/\b(llc|inc|co|corp|ltd|the)\b/g, ' ').replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

function stripWww(d) {
  return String(d || '').toLowerCase().replace(/^www\./, '');
}

export async function latestSnapshot(projectId) {
  const row = await one('SELECT id, fetched_at, data FROM gbp_snapshots WHERE project_id = ? ORDER BY id DESC LIMIT 1', [projectId]);
  if (!row) return null;
  return { id: row.id, fetchedAt: row.fetched_at, data: parseJson(row.data) || {} };
}

// Business identity: query overrides > GBP snapshot > project.settings > project name/domain.
export function businessFor(project, query = {}, snapshot = null) {
  const s = parseJson(project?.settings) || {};
  const p = snapshot?.data?.profile || {};
  // A service-area business hides its address; Google still returns a lat/lon, but it is a placeholder pin, not where
  // the business serves (project 2: 27 km east of Richmond, over rural Estill County). Only a profile with a street
  // address centres the grid on its pin; otherwise the project's city centre (or settings lat/lon) is used.
  const pinOk = !!(p.latitude && p.longitude && String(p.address || '').trim());
  const lat = Number(query.lat || s.lat || (pinOk ? p.latitude : null) || CITY_CENTERS[project?.location_code]?.lat || 0) || null;
  const lon = Number(query.lon || s.lon || (pinOk ? p.longitude : null) || CITY_CENTERS[project?.location_code]?.lon || 0) || null;
  return {
    name: String(query.business || s.business_name || p.title || project?.name || '').trim(),
    phone: String(query.phone || s.phone || p.phone || '').trim(),
    address: String(query.address || s.address || p.address || '').trim(),
    city: String(s.city || p.address_info?.city || '').trim(),
    domain: stripWww(project?.domain || p.domain || ''),
    cid: String(query.cid || s.cid || p.cid || '').trim() || null,
    lat, lon,
    latLonSource: query.lat ? 'query' : s.lat ? 'project settings' : pinOk ? 'GBP snapshot' : CITY_CENTERS[project?.location_code] ? `city centre (${locationName(project?.location_code)})` : null,
  };
}

// N x N grid around a centre. radiusKm = distance from the centre to the outer row/column.
// 1 degree of latitude = 110.574 km; 1 degree of longitude = 111.320 * cos(lat) km.
export function gridPoints(center, n = 3, radiusKm = 2) {
  n = Math.max(1, Math.min(7, Math.round(n)));
  if (n % 2 === 0) n += 1; // odd so the business sits on the centre cell
  const half = (n - 1) / 2;
  const step = half ? radiusKm / half : 0;
  const dLat = 1 / 110.574;
  const dLon = 1 / (111.32 * Math.cos((center.lat * Math.PI) / 180));
  const points = [];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      const kmNorth = (half - r) * step;
      const kmEast = (c - half) * step;
      points.push({ row: r, col: c, lat: +(center.lat + kmNorth * dLat).toFixed(6), lon: +(center.lon + kmEast * dLon).toFixed(6), kmNorth, kmEast });
    }
  }
  return { n, step, points };
}

// ---------- GBP rubric (our own; weights sum to 100; a check with no data is 'unknown' and excluded) ----------
// Sources for the thresholds: gbp-bible quick verdicts (description 750 max, categories primary + up to 9,
// posts auto-archive after 6 months) and the Paige audit shape. Changing a weight must break the fixture test.
export const GBP_RUBRIC = [
  { id: 'claimed', label: 'Profile claimed by the owner', weight: 10 },
  { id: 'primary_category', label: 'Primary category set', weight: 8 },
  { id: 'additional_categories', label: 'Additional categories (1-9)', weight: 5 },
  { id: 'description', label: 'Description length (250-750 chars, no URLs)', weight: 12 },
  { id: 'hours', label: 'Opening hours on 5+ days', weight: 10 },
  { id: 'website', label: 'Website link', weight: 8 },
  { id: 'phone', label: 'Phone number', weight: 8 },
  { id: 'photos', label: 'Photos (10+)', weight: 8 },
  { id: 'attributes', label: 'Attributes (3+)', weight: 6 },
  { id: 'rating', label: 'Rating 4.5+ with 10+ reviews', weight: 10 },
  { id: 'reply_rate', label: 'Owner replies to 80%+ of reviews', weight: 8 },
  { id: 'posts', label: 'A post in the last 30 days', weight: 5 },
  { id: 'qa', label: 'At least one answered question', weight: 2 },
];

function hoursDays(profile) {
  // DataForSEO my_business_info nests hours under work_time.work_hours (live shape); older fixtures used work_hours.
  const t = profile?.work_time?.work_hours?.timetable || profile?.work_hours?.timetable;
  if (!t || typeof t !== 'object') return null;
  return Object.values(t).filter((d) => Array.isArray(d) && d.length).length;
}

function daysSince(ts) {
  if (!ts) return null;
  const d = new Date(String(ts).replace(' ', 'T').replace(/ \+00:00$/, 'Z').replace(/\+00:00$/, 'Z'));
  if (Number.isNaN(d.getTime())) return null;
  return Math.floor((Date.now() - d.getTime()) / 86400000);
}

/**
 * scoreGbp(profile, extras) -> { score, earned, possible, measured, checks: [{ id, label, weight, earned, status, detail }] }
 *   profile: the google_business_info item from my_business_info
 *   extras:  { reviews: [{ owner_answer }] | null, posts: [{ timestamp }] | null, qa: [{ answers }] | null }
 * status: pass | partial | fail | unknown. Unknown checks are excluded from the denominator.
 */
export function scoreGbp(profile, extras = {}) {
  const p = profile || {};
  const checks = [];
  const add = (id, status, detail, fraction) => {
    const r = GBP_RUBRIC.find((x) => x.id === id);
    const earned = status === 'unknown' ? 0 : Math.round(r.weight * (fraction ?? (status === 'pass' ? 1 : status === 'partial' ? 0.5 : 0)) * 100) / 100;
    checks.push({ id, label: r.label, weight: r.weight, earned, status, detail });
  };

  add('claimed', p.is_claimed === true ? 'pass' : p.is_claimed === false ? 'fail' : 'unknown', p.is_claimed === true ? 'claimed' : p.is_claimed === false ? 'not claimed: verify the profile' : 'no data');
  add('primary_category', p.category ? 'pass' : 'fail', p.category || 'missing');
  const ac = Array.isArray(p.additional_categories) ? p.additional_categories.length : 0;
  add('additional_categories', ac >= 1 && ac <= 9 ? 'pass' : ac > 9 ? 'partial' : 'fail', `${ac} additional`);
  const desc = String(p.description || '');
  const hasUrl = /https?:\/\/|www\./i.test(desc);
  const dl = desc.length;
  add('description', dl >= 250 && dl <= 750 && !hasUrl ? 'pass' : dl > 0 ? 'partial' : 'fail', dl ? `${dl} chars${hasUrl ? ', contains a URL (not allowed)' : ''}${dl > 750 ? ', over the 750 limit' : ''}` : 'missing');
  const hd = hoursDays(p);
  add('hours', hd == null ? 'fail' : hd >= 5 ? 'pass' : hd >= 1 ? 'partial' : 'fail', hd == null ? 'no hours listed' : `${hd} day(s) with hours`);
  add('website', p.url || p.domain ? 'pass' : 'fail', p.url || p.domain || 'missing');
  add('phone', p.phone ? 'pass' : 'fail', p.phone || 'missing');
  const photos = Number(p.total_photos || 0);
  add('photos', photos >= 10 ? 'pass' : photos >= 1 ? 'partial' : 'fail', `${photos} photo(s)`);
  // Live shape (measured 2026-09-29): attributes = { available_attributes: { <group>: [..] }, unavailable_attributes: {..} }.
  const av = p.attributes?.available_attributes;
  const attrs = av && typeof av === 'object'
    ? Object.values(av).reduce((n, v) => n + (Array.isArray(v) ? v.length : 1), 0)
    : p.attributes && typeof p.attributes === 'object' ? Object.values(p.attributes).reduce((n, v) => n + (Array.isArray(v) ? v.length : v && typeof v === 'object' ? Object.keys(v).length : 1), 0) : 0;
  add('attributes', attrs >= 3 ? 'pass' : attrs >= 1 ? 'partial' : 'fail', `${attrs} attribute(s)`);
  const rv = Number(p.rating?.value || 0);
  const votes = Number(p.rating?.votes_count || 0);
  add('rating', rv >= 4.5 && votes >= 10 ? 'pass' : rv >= 4.0 || (rv >= 4.5 && votes > 0) ? 'partial' : rv > 0 ? 'fail' : 'unknown', rv ? `${rv} from ${votes} review(s)` : 'no rating data');
  const reviews = extras.reviews;
  if (Array.isArray(reviews) && reviews.length) {
    const replied = reviews.filter((r) => r.owner_answer).length;
    const rate = replied / reviews.length;
    add('reply_rate', rate >= 0.8 ? 'pass' : rate >= 0.4 ? 'partial' : 'fail', `${Math.round(rate * 100)}% of ${reviews.length} fetched review(s) answered`);
  } else add('reply_rate', 'unknown', 'fetch reviews on the Review Management page');
  const posts = extras.posts;
  if (Array.isArray(posts)) {
    const newest = posts.map((x) => daysSince(x.timestamp)).filter((d) => d != null).sort((a, b) => a - b)[0];
    add('posts', newest == null ? 'fail' : newest <= 30 ? 'pass' : newest <= 90 ? 'partial' : 'fail', newest == null ? 'no posts found' : `last post ${newest} day(s) ago`);
  } else add('posts', 'unknown', 'posts not fetched yet');
  const qa = extras.qa;
  if (Array.isArray(qa)) {
    const answered = qa.filter((x) => Array.isArray(x.items) && x.items.length).length;
    add('qa', answered >= 1 ? 'pass' : 'fail', `${qa.length} question(s), ${answered} answered`);
  } else add('qa', 'unknown', 'Q&A not fetched yet');

  const measured = checks.filter((c) => c.status !== 'unknown');
  const possible = measured.reduce((n, c) => n + c.weight, 0);
  const earned = Math.round(measured.reduce((n, c) => n + c.earned, 0) * 100) / 100;
  return { score: possible ? Math.round((earned / possible) * 100) : null, earned, possible, measured: measured.length, total: checks.length, checks };
}

// ---------- NAP checker (Listing Management v1) ----------
// The directory catalog lives in src/seo/citations.js (2026-11-30: extended from 37 to the full
// ~80-source set with signup URL, tier, cost and address metadata; the unified optimizer reads the
// same catalog for citation-gap actions). DIRECTORIES stays the name this file has always used.
export const DIRECTORIES = CITATION_SOURCES;

// Semrush's "Overall assessment" (Poor / Fair / Good) and "Listings to fix": share of checked directories that are missing or wrong.
export function listingAssessment(summary) {
  const checked = Number(summary?.checked) || 0;
  const toFix = checked ? checked - (Number(summary.found) || 0) + (Number(summary.mismatch) || 0) : 0;
  const share = checked ? toFix / checked : 0;
  return { toFix, checked, assessment: !checked ? '—' : share >= 0.7 ? 'Poor' : share >= 0.4 ? 'Fair' : 'Good' };
}

function findPhones(text) {
  return [...String(text || '').matchAll(/\(?\b\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g)].map((m) => normalizePhone(m[0]));
}

/**
 * napCheck(serpItems, business) -> { rows: [{ directory, domain, found, url, title, name, phone, status, detail }], summary }
 * serpItems: organic items (domain, url, title, description) from one or more SERP calls.
 */
export function napCheck(serpItems, business) {
  const wantName = normalizeName(business.name);
  const wantPhone = normalizePhone(business.phone);
  const streetNo = (String(business.address || '').match(/^\d+/) || [null])[0];
  const rows = DIRECTORIES.map((d) => {
    // Manual-check sources (Google, Apple, the aggregators, map data) never surface reliably as
    // Google organic results; presence there is proven by a saved listing URL, not by this check.
    if (d.checkVia === 'manual') return { directory: d.name, domain: d.domain, found: false, url: null, title: null, name: null, phone: null, address: null, status: 'not checked', detail: 'Manual-check source: it does not surface in Google SERPs. Save the listing URL below once claimed and Verify pages will read it.' };
    const hits = (serpItems || []).filter((it) => { const dom = stripWww(it.domain); return dom === d.domain || dom.endsWith(`.${d.domain}`); });
    if (!hits.length) return { directory: d.name, domain: d.domain, found: false, url: null, title: null, name: null, phone: null, address: null, status: 'not found', detail: 'No result for this directory in the checked SERPs.' };
    // BUG-036: a directory result counts as our listing only when it names the business or shows its phone. A
    // generic list page ("The 10 Best Roofing Repair Services in Lexington") is not ours.
    const blobOf = (h) => `${h.title || ''} ${h.description || ''}`;
    const ours = (h) => (wantName && normalizeName(blobOf(h)).includes(wantName)) || (wantPhone && findPhones(blobOf(h)).includes(wantPhone));
    const hit = hits.find(ours) || hits[0];
    const blob = blobOf(hit);
    const nameOk = wantName ? normalizeName(blob).includes(wantName) : null;
    const phones = findPhones(blob);
    const phoneOk = wantPhone ? (phones.includes(wantPhone) ? true : phones.length ? false : null) : null;
    const addrOk = streetNo ? (blob.includes(streetNo) ? true : null) : null;
    let status = 'match';
    let detail = 'Name and phone match the snippet.';
    if (phoneOk === false) { status = 'phone mismatch'; detail = `Snippet shows ${phones.join(', ')} instead of ${wantPhone}.`; }
    else if (nameOk === false && phoneOk === true) { status = 'name variant'; detail = 'Phone matches but the name reads differently; open the listing.'; }
    else if (nameOk === false && phoneOk == null) return { directory: d.name, domain: d.domain, found: false, url: hit.url, ...gotoFields(hit), title: hit.title, name: false, phone: null, address: null, status: 'not ours', detail: 'Google showed a page on this site, but it names neither the business nor its phone (a list or category page). Not counted as a listing.' };
    else if (nameOk && phoneOk == null) { status = 'phone not shown'; detail = 'Name matches; phone not visible in the snippet.'; }
    return { directory: d.name, domain: d.domain, found: true, url: hit.url, ...gotoFields(hit), title: hit.title, name: nameOk, phone: phoneOk, address: addrOk, status, detail };
  });
  const summary = { checked: rows.filter((r) => r.status !== 'not checked').length, catalog: rows.length, found: rows.filter((r) => r.found).length, match: rows.filter((r) => r.status === 'match').length, mismatch: rows.filter((r) => r.status === 'phone mismatch' || r.status === 'name variant').length };
  return { rows, summary };
}

// D-473: a Google result wrapped in a goto link carries only the directory's site root in url (url_exact false) and the
// link in goto_url. The row keeps both so the link can be resolved to the listing page before it is saved or fetched.
function gotoFields(hit) {
  return hit.goto_url ? { goto_url: hit.goto_url, url_exact: hit.url_exact !== false } : {};
}

// Resolves the goto links of found listing rows (one request each, at most `limit`) without touching the directory key.
// A "not ours" row (a list page on that directory) keeps its site root: nobody fetches it.
// A row stored before D-473 holds the goto link itself as url; it is treated the same way, with the directory's site
// root as the stand-in when the link does not resolve. Returns new row objects.
export async function resolveListingRows(rows, { fetchImpl = deps.gotoFetch, limit = DIRECTORIES.length } = {}) {
  const fixed = (rows || []).map((r) => (r && isGotoUrl(r.url) ? { ...r, goto_url: r.url, url: `https://${r.domain}/`, url_exact: false } : { ...r }));
  // domain = the directory: a Location on another site is refused (a listing on yelp.com must be on yelp.com).
  const wrap = fixed.filter((r) => r.found && r.url && r.goto_url && r.url_exact === false).map((r) => ({ r, goto_url: r.goto_url, url_exact: false, url: r.url, domain: r.domain || null }));
  await resolveGotoUrlsFor(wrap, { limit, fetchImpl });
  for (const w of wrap) if (w.url_exact) { w.r.url = w.url; w.r.url_exact = true; }
  return fixed;
}

// Saved listing URLs (listing_urls) turn the directory table into the full list with a status per site: a URL
// we know (saved by hand) beats a SERP sighting, and Verify pages reads both. "missing" = no saved URL and
// Google showed none. mergeSavedListings(rows, saved) keeps every directory row and marks its source.
export function mergeSavedListings(rows, saved) {
  const byDir = new Map((saved || []).map((x) => [x.directory, x.url]));
  const base = rows && rows.length ? rows : DIRECTORIES.map((d) => ({ directory: d.name, domain: d.domain, found: false, url: null, title: null, status: 'not checked', detail: 'No SERP check yet.' }));
  return base.map((r) => {
    const url = byDir.get(r.domain);
    const plain = { ...r }; // a URL saved by hand is exact; the SERP row's goto link no longer applies
    delete plain.goto_url;
    delete plain.url_exact;
    if (url) return { ...plain, found: true, url, source: 'saved', status: r.found && r.url && r.url !== url ? r.status : (r.found ? r.status : 'saved (unverified)'), detail: r.found ? r.detail : 'Saved by hand; press Verify pages to read it.' };
    return { ...r, source: r.found ? 'SERP' : '' };
  });
}
export function siteStatus(r) {
  if (r.page?.checked) return r.page.status === 'page match' ? 'listed, NAP correct' : r.page.status === 'page mismatch' ? 'listed, NAP wrong' : `listed, ${r.page.status}`;
  if (r.found) return r.status === 'match' ? 'listed (snippet matches)' : r.status === 'phone mismatch' || r.status === 'name variant' ? 'listed, check NAP' : 'listed, unverified';
  return r.status === 'not checked' ? 'not checked' : 'missing';
}

// Own fetch of a listing page: is our name / phone / street number really on it? Free (no DataForSEO call).
// Pure given a fetch function, so tests inject a fake. Returns { checked, status, name, phone, address, detail }.
export function pageNap(html, business) {
  const text = String(html || '').replace(/<(script|style|noscript)[\s\S]*?<\/>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
  const wantName = normalizeName(business.name);
  const wantPhone = normalizePhone(business.phone);
  const streetNo = (String(business.address || '').match(/^\d+/) || [null])[0];
  const nameOk = wantName ? normalizeName(text).includes(wantName) : null;
  const phones = [...new Set(findPhones(text))];
  const phoneOk = wantPhone ? (phones.includes(wantPhone) ? true : phones.length ? false : null) : null;
  const addrOk = streetNo ? (text.includes(streetNo) ? true : null) : null;
  let status = 'page match';
  let detail = 'Name and phone are on the page.';
  if (phoneOk === false) { status = 'page phone mismatch'; detail = `Page shows ${phones.slice(0, 3).join(', ')}, expected ${wantPhone}.`; }
  else if (nameOk === false) { status = 'page name differs'; detail = 'The business name is not on the page as written.'; }
  else if (phoneOk == null) { status = 'page phone not shown'; detail = 'The page does not show a phone number.'; }
  return { checked: true, status, name: nameOk, phone: phoneOk, address: addrOk, detail };
}

export async function verifyListingPages(rows, business, fetchFn = (...a) => deps.fetch(...a), { max = 12, gotoFetch = deps.gotoFetch } = {}) {
  const out = [];
  let n = 0;
  // D-473: resolve goto links first (only the rows this pass may fetch). A row still holding only the directory's site
  // root is not fetched: the home page of yelp.com says nothing about our listing.
  const found = (rows || []).filter((r) => r.found && r.url);
  const resolved = await resolveListingRows(found, { fetchImpl: gotoFetch });
  const byRow = new Map(found.map((r, i) => [r, resolved[i]]));
  for (const orig of rows) {
    const r = byRow.get(orig) || orig;
    if (!r.found || !r.url || n >= max) { out.push(r); continue; }
    if (r.url_exact === false || isGotoUrl(r.url)) { out.push({ ...r, page: { checked: false, status: 'page not fetched', detail: 'Google hid the link to this listing and it could not be resolved; open the listing by hand or save its URL.' } }); continue; }
    n++;
    try {
      const res = await fetchFn(r.url, { redirect: 'follow', signal: AbortSignal.timeout(12000), headers: { 'user-agent': 'Mozilla/5.0 (compatible; RankHubBot/1.0; +https://ops.example.com)', accept: 'text/html' } });
      if (!res.ok) { out.push({ ...r, page: { checked: false, status: `page ${res.status}`, detail: `The directory answered HTTP ${res.status} to our fetch (many block bots); open the listing by hand.` } }); continue; }
      out.push({ ...r, page: pageNap(await res.text(), business) });
    } catch (e) { out.push({ ...r, page: { checked: false, status: 'page not fetched', detail: e.message } }); }
  }
  return out;
}

// ---------- DataForSEO task_get (GET) + the polling job ----------
function authHeader() {
  return 'Basic ' + Buffer.from(`${config.dataforseo.login}:${config.dataforseo.password}`).toString('base64');
}

// GET v3/<base>/task_get[/<variant>]/<id>. Free: the account is charged when the task is posted.
export async function taskGet(base, id) {
  const url = `${LIVE}${base.replace(/^\/+|\/+$/g, '')}/${encodeURIComponent(id)}`;
  const res = await deps.fetch(url, { headers: { Authorization: authHeader() } });
  const json = await res.json();
  const t = json?.tasks?.[0];
  if (!t) return { ready: false, error: `no task in response (${json?.status_code || res.status})` };
  // 40601 Task Handed / 40602 Task In Queue: not ready yet. 20000 ready. 40102 no results. Others: failed.
  if (t.status_code === 40601 || t.status_code === 40602) return { ready: false };
  if (t.status_code === 20000) return { ready: true, result: t.result || [] };
  if (t.status_code === 40102) return { ready: true, result: [], noResults: true };
  return { ready: true, error: `DataForSEO task ${t.status_code}: ${t.status_message}` };
}

// One polling job for every task_post lane: payload { base, taskId, kind, projectId, keyword }.
// kind reviews -> reviews table; updates|qa|merchant -> stored on the job result.
registerJob('dfs_task', async (job) => {
  const { base, taskId, kind, projectId } = job.payload;
  if (!taskId) return { done: true, result: { error: 'no taskId' } };
  const r = await taskGet(base, taskId);
  if (!r.ready) {
    if ((job.attempts || 0) >= 30) return { done: true, result: { error: 'task never became ready (30 polls)' } };
    return { done: false, next: new Date(Date.now() + 2 * 60 * 1000) };
  }
  if (r.error) return { done: true, result: { error: r.error } };
  const items = r.result?.[0]?.items || [];
  if (kind === 'reviews') {
    let n = 0;
    const fresh = [];
    for (const it of items) {
      if (!it.review_id) continue;
      const when = it.timestamp ? new Date(String(it.timestamp).replace(' ', 'T').replace(/ ?\+00:00$/, 'Z')) : null;
      // GHL-354 (Batch S): remember which reviews are genuinely new here; after the upserts, each new one is
      // matched to a contact by exact author name and fires new_review_received (reputation.noteGoogleReview).
      const prior = await one('SELECT 1 AS x FROM reviews WHERE project_id=? AND review_id=?', [projectId, it.review_id]);
      await q('INSERT INTO reviews (project_id, review_id, author, rating, text, review_time, owner_answer) VALUES (?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE author = VALUES(author), rating = VALUES(rating), text = VALUES(text), review_time = VALUES(review_time), owner_answer = VALUES(owner_answer), fetched_at = NOW()',
        [projectId, it.review_id, it.profile_name || null, it.rating?.value ?? null, it.review_text || null, when && !Number.isNaN(when.getTime()) ? when : null, it.owner_answer || null]);
      if (!prior) fresh.push({ review_id: it.review_id, author: it.profile_name || '', rating: it.rating?.value ?? null });
      n++;
    }
    if (fresh.length) {
      const ws = await one('SELECT workspace_id FROM projects WHERE id=?', [projectId]);
      if (ws) {
        const { noteGoogleReview } = await import('../crm/reputation.js');
        for (const f of fresh) await noteGoogleReview({ workspaceId: ws.workspace_id, projectId }, f).catch(() => {});
      }
    }
    return { done: true, result: { kind, stored: n, reviews_count: r.result?.[0]?.reviews_count ?? null, rating: r.result?.[0]?.rating?.value ?? null } };
  }
  if (kind === 'rival_reviews') return storeRivalReviews(job, r);
  return { done: true, result: { kind, items: items.slice(0, 60), items_count: items.length, noResults: !!r.noResults } };
});

// Lane 9 (G101): a rival's recent reviews -> velocity (reviews in the last 30 days of the fetched set). Only the
// counts are stored, not the rivals' review texts.
async function storeRivalReviews(job, r) {
  const { projectId, rivalKey } = job.payload;
  if (r.error) {
    await q('UPDATE local_rival_reviews SET status = "failed", error = ? WHERE project_id = ? AND rival_key = ?', [String(r.error).slice(0, 500), projectId, rivalKey]);
    return { done: true, result: { kind: 'rival_reviews', error: r.error } };
  }
  const res = r.result?.[0] || {};
  const reviews = (res.items || []).map((it) => ({ review_time: it.timestamp ? new Date(String(it.timestamp).replace(' ', 'T').replace(/ ?\+00:00$/, 'Z')) : null }));
  const v = velocity(reviews);
  await q('UPDATE local_rival_reviews SET status = "done", error = NULL, reviews_count = ?, rating = ?, fetched = ?, last30 = ?, oldest = ?, newest = ?, fetched_at = NOW() WHERE project_id = ? AND rival_key = ?',
    [res.reviews_count ?? null, res.rating?.value ?? null, v.fetched, v.last30, v.oldest, reviews.map((x) => x.review_time).filter(Boolean).sort((a, b) => b - a)[0] || null, projectId, rivalKey]);
  return { done: true, result: { kind: 'rival_reviews', rivalKey, fetched: v.fetched, last30: v.last30 } };
}

// One set of scoring inputs for every page that shows the GBP Optimization score (Local dashboard, GBP Optimization,
// GBP audit). Before 2026-10-12 the audit page scored the snapshot with no reviews and the dashboard without posts
// or Q&A, so the same snapshot read 82 on one page and 84 on another.
export async function gbpScoreForProject(workspace, project, snap) {
  const profile = snap?.data?.profile;
  if (!profile || !project) return null;
  const reviews = await q('SELECT owner_answer FROM reviews WHERE project_id = ?', [project.id]);
  const postsJob = workspace ? await latestJobResult(workspace.id, 'updates', project.id) : null;
  const posts = postsJob?.state === 'done' && postsJob.result?.items ? postsJob.result.items : null;
  const qa = Array.isArray(snap?.data?.qa) ? snap.data.qa : null;
  return scoreGbp(profile, { reviews: reviews.length ? reviews : null, posts, qa });
}

async function latestJobResult(workspaceId, kind, projectId, keyword = null) {
  const rows = await q('SELECT id, state, result, payload, created_at, updated_at FROM jobs WHERE workspace_id = ? AND type = "dfs_task" AND JSON_EXTRACT(payload, "$.kind") = ? AND JSON_EXTRACT(payload, "$.projectId") = ? ORDER BY id DESC LIMIT 20', [workspaceId, kind, projectId]);
  for (const r of rows) {
    const payload = parseJson(r.payload) || {};
    if (keyword != null && payload.keyword !== keyword) continue;
    return { ...r, payload, result: parseJson(r.result) };
  }
  return null;
}

// Posts a task and queues the poll. Returns { jobId, cost, taskId }.
export async function postTask(dfs, workspaceId, base, task, meta) {
  const r = await dfs.call(`${base}/task_post`, task, { ttlDays: 1 });
  const taskId = r.raw?.tasks?.[0]?.id || null;
  const pollBase = meta.pollBase || `${base}/task_get`;
  const key = meta.kind === 'merchant' ? JSON.stringify([meta.kind,meta.projectId,meta.keyword,meta.location])
    : `${meta.kind}:${meta.projectId}:${meta.keyword || ''}`;
  const jobId = await enqueue('dfs_task', { base: pollBase, taskId, ...meta, key }, { workspaceId, dedupe: true, runAfter: new Date(Date.now() + 60 * 1000) });
  return { jobId, cost: r.cost, cached: r.cached, taskId };
}

function needProject() {
  return { state: 'empty', message: 'Create a project first. Local tools work on one business per project.', actions: [{ label: 'New project', href: '/projects/new' }] };
}

function dfsNeeds(e) {
  if (e?.code === 'needs_run') return { state: 'empty', message: e.message };
  if (e?.code === 'needs_credentials') return { state: 'needs', message: e.message, needs: { what: 'DataForSEO credentials', envVar: 'DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD' } };
  if (e?.code === 'cap_reached') return { state: 'error', message: e.message };
  return null;
}

// ---------- local/dashboard ----------
registerTool('local/dashboard', async ({ workspace, project }) => {
  if (!project) return needProject();
  const snap = await latestSnapshot(project.id);
  const p = snap?.data?.profile || null;
  const rv = await one('SELECT COUNT(*) AS n, SUM(owner_answer IS NOT NULL) AS answered, SUM(reply_draft IS NOT NULL AND replied = 0) AS drafted, AVG(rating) AS avg FROM reviews WHERE project_id = ?', [project.id]);
  const lastRun = await one('SELECT id, keyword, grid, run_at, cost FROM map_rank_runs WHERE project_id = ? ORDER BY id DESC LIMIT 1', [project.id]);
  const lastCheck = await one('SELECT id, run_at, results FROM listing_checks WHERE project_id = ? ORDER BY id DESC LIMIT 1', [project.id]);
  const score = p ? await gbpScoreForProject(workspace, project, snap) : null;
  const grid = lastRun ? parseJson(lastRun.grid) : null;
  const positions = grid?.cells?.map((c) => c.position).filter((x) => x != null) || [];
  const avgPos = positions.length ? Math.round((positions.reduce((a, b) => a + b, 0) / positions.length) * 10) / 10 : null;
  const check = lastCheck ? parseJson(lastCheck.results) : null;
  const n = Number(rv?.n || 0);
  const kpis = [
    { label: 'GBP score', value: score?.score ?? '—', sub: p ? `${score.measured} of ${score.total} checks measured` : 'fetch the profile on GBP Optimization' },
    { label: 'Google rating', value: p?.rating?.value ?? '—', sub: p ? `${p.rating?.votes_count ?? 0} reviews on Google` : 'no snapshot' },
    { label: 'Reviews fetched', value: n, sub: n ? `${Number(rv.answered || 0)} answered · ${Number(rv.drafted || 0)} drafts waiting` : 'fetch on Review Management' },
    { label: 'Map rank (last grid)', value: avgPos ?? '—', sub: lastRun ? `"${lastRun.keyword}" · ${positions.length}/${grid?.cells?.length || 0} cells ranked` : 'no grid run yet' },
  ];
  const tables = [];
  if (p) {
    tables.push({
      title: 'Profile card',
      columns: [{ key: 'field', label: 'Field' }, { key: 'value', label: 'Value' }],
      rows: [
        { field: 'Name', value: p.title }, { field: 'Category', value: p.category }, { field: 'Address', value: p.address }, { field: 'Phone', value: p.phone },
        { field: 'Website', value: p.url }, { field: 'Claimed', value: p.is_claimed == null ? null : p.is_claimed ? 'yes' : 'no' }, { field: 'Photos', value: p.total_photos },
        { field: 'Status', value: p.work_time?.work_hours?.current_status ?? p.work_hours?.current_status }, { field: 'CID', value: p.cid },
      ],
    });
  }
  if (check) {
    tables.push({ title: 'Last listing check', columns: [{ key: 'k', label: 'Metric' }, { key: 'v', label: 'Value', align: 'right' }], rows: [{ k: 'Directories found', v: check.summary?.found }, { k: 'Matching', v: check.summary?.match }, { k: 'Mismatched', v: check.summary?.mismatch }], note: `Run ${new Date(lastCheck.run_at).toISOString().slice(0, 16).replace('T', ' ')} UTC` });
  }
  return {
    state: p ? 'ok' : 'empty',
    message: p ? undefined : 'No GBP snapshot yet. Fetch the profile once from GBP Optimization; everything on this page reads from it.',
    actions: p ? undefined : [{ label: 'Open GBP Optimization', href: `/local/gbp-optimization?project=${project.id}` }],
    kpis, tables,
    source: { name: 'RankHub database (GBP snapshot, reviews, grid runs, listing checks)', fetchedAt: snap?.fetchedAt || new Date(), cost: 0, cached: true },
    computed: 'GBP score = points earned / points possible over the checks that have data, x 100 (rubric on the GBP Optimization page). Map rank = mean position over grid cells where the business appeared. Nothing here calls DataForSEO; each figure carries the fetched-at time of its snapshot.',
  };
});

// ---------- local/gbp-optimization ----------
registerTool('local/gbp-optimization', async ({ req, workspace, project, dfs, input }) => {
  if (!project) return needProject();
  const query = req?.query || {};
  const action = input.run ? String(query.action || '') : '';
  let snap = await latestSnapshot(project.id);
  const biz = businessFor(project, query, snap);
  let fetchedNow = null;
  let error = null;
  if (action === 'refresh' && biz.name) {
    try {
      const task = { keyword: biz.cid ? `cid:${biz.cid}` : biz.name, location_code: project.location_code, language_code: 'en' };
      const r = await dfs.call('business_data/google/my_business_info/live', task, { ttlDays: 1, force: query.force === '1' });
      const item = (r.result?.[0]?.items || []).find((x) => x.type === 'google_business_info') || null;
      if (!item) error = r.noResults ? `Google returned no business for "${task.keyword}" in ${locationName(project.location_code)}. Try the exact name shown on Google Maps, or paste the CID.` : 'No google_business_info item in the response.';
      else {
        const gs = await q('INSERT INTO gbp_snapshots (project_id, data) VALUES (?, ?)', [project.id, JSON.stringify({ profile: item, keyword: task.keyword, cost: r.cost })]);
        await recordGbpSnapshot({ projectId: project.id, profile: item, source: r.cached ? 'page (cached)' : 'page', gbpSnapshotId: gs.insertId, cost: r.cost });
        snap = await latestSnapshot(project.id);
        fetchedNow = r;
      }
    } catch (e) {
      const n = dfsNeeds(e);
      if (n) return { ...n, view: 'local-gbp-optimization', extra: { biz, snapshot: null, rubric: GBP_RUBRIC } };
      error = e.message;
    }
  } else if (action === 'refresh_qa' && biz.name) {
    try {
      const r = await dfs.call('business_data/google/questions_and_answers/live', { keyword: biz.cid ? `cid:${biz.cid}` : biz.name, location_code: project.location_code, language_code: 'en', depth: 20 }, { ttlDays: 7 });
      const items = r.result?.[0]?.items || [];
      if (snap) await q('UPDATE gbp_snapshots SET data = JSON_SET(data, "$.qa", JSON_EXTRACT(?, "$")) WHERE id = ?', [JSON.stringify(items.slice(0, 50)), snap.id]);
      snap = await latestSnapshot(project.id);
      fetchedNow = r;
    } catch (e) { const n = dfsNeeds(e); if (n) return { ...n, view: 'local-gbp-optimization', extra: { biz, snapshot: snap, rubric: GBP_RUBRIC } }; error = e.message; }
  } else if (action === 'refresh_posts' && biz.name) {
    try {
      const posted = await postTask(dfs, workspace.id, 'business_data/google/my_business_updates', { keyword: biz.cid ? `cid:${biz.cid}` : biz.name, location_code: project.location_code, language_code: 'en', depth: 10 }, { kind: 'updates', projectId: project.id, keyword: biz.name });
      fetchedNow = posted;
    } catch (e) { const n = dfsNeeds(e); if (n) return { ...n, view: 'local-gbp-optimization', extra: { biz, snapshot: snap, rubric: GBP_RUBRIC } }; error = e.message; }
  }

  const profile = snap?.data?.profile || null;
  const postsJob = await latestJobResult(workspace.id, 'updates', project.id);
  const posts = postsJob?.state === 'done' && postsJob.result?.items ? postsJob.result.items : null;
  const qa = Array.isArray(snap?.data?.qa) ? snap.data.qa : null;
  const score = profile ? await gbpScoreForProject(workspace, project, snap) : null;

  const tables = [];
  if (score) {
    tables.push({
      title: `Rubric (${score.measured} of ${score.total} checks measured)`,
      columns: [{ key: 'label', label: 'Check' }, { key: 'status', label: 'Status' }, { key: 'earned', label: 'Points', align: 'right' }, { key: 'weight', label: 'Max', align: 'right' }, { key: 'detail', label: 'Detail' }],
      rows: score.checks,
      note: 'Unknown checks (no data yet) are left out of the denominator instead of scored as failures.',
    });
  }
  const state = profile ? 'ok' : error ? 'error' : 'empty';
  return {
    state,
    message: error || (profile ? undefined : 'No snapshot yet. Enter the business name exactly as it appears on Google Maps and fetch the profile (one my_business_info call' + priceText(req.auth, ', about $0.003') + ').'),
    kpis: [
      { label: 'GBP score', value: score?.score ?? '—', sub: score ? `${score.earned} of ${score.possible} points` : 'no snapshot' },
      { label: 'Failing checks', value: score ? score.checks.filter((c) => c.status === 'fail').length : '—', sub: score ? `${score.checks.filter((c) => c.status === 'partial').length} partial` : '' },
      { label: 'Rating', value: profile?.rating?.value ?? '—', sub: profile ? `${profile.rating?.votes_count ?? 0} reviews` : '' },
      { label: 'Posts job', value: postsJob ? postsJob.state : 'not queued', sub: postsJob?.result?.error ? postsJob.result.error : posts ? `${posts.length} post(s)` : '' },
    ],
    charts: score ? [{ id: 'rubric', type: 'bar', title: 'Points earned vs maximum, per check', labels: score.checks.map((c) => c.id), datasets: [{ label: 'Earned', data: score.checks.map((c) => c.earned) }, { label: 'Max', data: score.checks.map((c) => c.weight) }], height: 90 }] : undefined,
    tables,
    view: 'local-gbp-optimization',
    extra: { biz, snapshot: snap, rubric: GBP_RUBRIC, profile, postsJob, qaCount: qa ? qa.length : null },
    source: { name: 'DataForSEO Business Data (my_business_info' + (qa ? ', questions_and_answers' : '') + (posts ? ', my_business_updates' : '') + ') · our rubric', fetchedAt: fetchedNow?.fetchedAt || snap?.fetchedAt || new Date(), cost: fetchedNow?.cost ?? 0, cached: fetchedNow ? !!fetchedNow.cached : !!snap },
    computed: `Score = points earned / points possible x 100, counting only checks with data. This is not the Paige score on Local > GBP Audit: that one has its own 100-point rulebook and counts unmeasured checks as 0, so it reads lower for the same profile (BUG-035). Weights (sum 100): ${GBP_RUBRIC.map((r) => `${r.id} ${r.weight}`).join(', ')}. Thresholds follow Google's own limits from the gbp-bible: description 750 chars max and no URLs, primary + up to 9 categories, posts archive after 6 months. Reply rate uses the reviews fetched on Review Management; posts and Q&A are separate fetches and stay "unknown" until run.`,
  };
});

// ---------- local/reviews ----------
registerTool('local/reviews', async ({ req, workspace, project, dfs, input }) => {
  if (!project) return needProject();
  const query = req?.query || {};
  const action = input.run ? String(query.action || '') : '';
  const snap = await latestSnapshot(project.id);
  const biz = businessFor(project, query, snap);
  let notice = null;
  let posted = null;
  if (action === 'fetch' && biz.name) {
    try {
      posted = await postTask(dfs, workspace.id, 'business_data/google/reviews', { keyword: biz.cid ? `cid:${biz.cid}` : biz.name, location_code: project.location_code, language_code: 'en', depth: Math.min(100, Math.max(10, Number(query.depth || 20))), sort_by: 'newest' }, { kind: 'reviews', projectId: project.id, keyword: biz.name });
      notice = `Review task posted (job #${posted.jobId}). The queue polls it every 2 minutes; reload this page.`;
    } catch (e) { const n = dfsNeeds(e); if (n) return { ...n, view: 'local-reviews', extra: { biz, reviews: [], claude: claudeReady() } }; notice = e.message; }
  } else if (action === 'draft' && query.review_id) {
    const rv = await one('SELECT * FROM reviews WHERE project_id = ? AND review_id = ?', [project.id, query.review_id]);
    if (!rv) notice = 'Review not found.';
    else if (!claudeReady()) return { state: 'needs', message: 'Reply drafts need the Claude key.', needs: needsClaude(), view: 'local-reviews', extra: { biz, reviews: await listReviews(project.id), claude: false } };
    else {
      try {
        const g = await draftThroughGate({
          system: `You draft replies to Google reviews for the owner of ${biz.name || project.name}. Write in first person plural, warm and specific, 2-4 sentences, no discounts or promises, no phone numbers or URLs. Thank the reviewer by name if given. For a negative review: apologise once, take responsibility without admitting legal fault, and invite them to contact the office to make it right. No profanity, religion or politics. Return only the reply text.`,
          user: `Reviewer: ${rv.author || 'Anonymous'}
Rating: ${rv.rating ?? 'n/a'} of 5
Review: ${rv.text || '(no text, rating only)'}`,
          maxTokens: 400,
          project,
        });
        const out = g.out;
        if (g.ok) await q('UPDATE reviews SET reply_draft = ? WHERE id = ?', [out.text, rv.id]);
        await q('INSERT INTO content_docs (workspace_id, project_id, kind, title, body, meta) VALUES (?, ?, "reply", ?, ?, ?)', [workspace.id, project.id, `Reply to ${rv.author || 'a review'} (${rv.rating ?? '?'} stars)`, out.text, JSON.stringify({ review_id: rv.review_id, model: out.model, usage: out.usage, qa: { ok: g.ok, failing: g.failing, retried: g.retried } })]);
        notice = g.ok ? `Draft written (${out.usage?.output ?? '?'} output tokens${g.retried ? ', regenerated once to pass the gate' : ''}). Review it below, then post it in the Google Business Profile app; RankHub never publishes.` : `Draft blocked by the publish gate (${g.failing.join(', ')}); it is saved in My Content flagged, not as a reply draft. Try again or write it by hand.`;
      } catch (e) { notice = `Claude: ${e.message}`; }
    }
  } else if (action === 'replied' && query.review_id) {
    await q('UPDATE reviews SET replied = 1 WHERE project_id = ? AND review_id = ?', [project.id, query.review_id]);
    notice = 'Marked as replied.';
  }
  const allReviews = await listReviews(project.id);
  const isReplied = (r) => !!(r.owner_answer || r.replied);
  const RTABS = { all: () => true, 'needs-reply': (r) => !isReplied(r), replied: isReplied, '5-star': (r) => Math.round(Number(r.rating)) === 5, '4-star': (r) => Math.round(Number(r.rating)) === 4, '3-star': (r) => Math.round(Number(r.rating)) === 3, low: (r) => r.rating != null && Number(r.rating) <= 2 };
  const rtab = RTABS[input.tab] ? input.tab : 'all';
  const reviewTabs = [['all', 'All'], ['needs-reply', 'Needs reply'], ['replied', 'Replied'], ['5-star', '5 stars'], ['4-star', '4 stars'], ['3-star', '3 stars'], ['low', '1-2 stars']].map(([key, label]) => ({ key, label, count: allReviews.filter(RTABS[key]).length }));
  const reviews = allReviews.filter(RTABS[rtab]);
  const job = await latestJobResult(workspace.id, 'reviews', project.id);
  const rated = allReviews.filter((r) => r.rating != null);
  const avg = rated.length ? Math.round((rated.reduce((n, r) => n + Number(r.rating), 0) / rated.length) * 100) / 100 : null;
  const answered = allReviews.filter((r) => r.owner_answer || r.replied).length;
  const dist = [1, 2, 3, 4, 5].map((s) => rated.filter((r) => Math.round(Number(r.rating)) === s).length);
  const collecting = job && job.state !== 'done' && job.state !== 'failed';
  return {
    state: allReviews.length ? 'ok' : collecting ? 'collecting' : job?.result?.error ? 'error' : 'empty',
    tabs: allReviews.length ? reviewTabs : undefined,
    message: notice || (job?.result?.error ? `Review fetch failed: ${job.result.error}` : allReviews.length ? undefined : collecting ? `Review task queued (job #${job.id}); results land on the next queue tick.` : 'No reviews fetched yet. Post a review task below (reviews arrive through the queue; DataForSEO has no live reviews endpoint).'),
    kpis: [
      { label: 'Reviews fetched', value: allReviews.length, sub: job?.result?.reviews_count != null ? `${job.result.reviews_count} on Google` : '' },
      { label: 'Average rating', value: avg ?? '—', sub: `${rated.length} rated` },
      { label: 'Answered', value: allReviews.length ? `${Math.round((answered / allReviews.length) * 100)}%` : '—', sub: `${answered} of ${allReviews.length}` },
      { label: 'Drafts waiting', value: allReviews.filter((r) => r.reply_draft && !r.replied).length, sub: claudeReady() ? 'Claude connected' : 'Claude key missing' },
    ],
    charts: rated.length ? [{ id: 'dist', type: 'bar', title: 'Rating distribution (fetched reviews)', labels: ['1', '2', '3', '4', '5'], datasets: [{ label: 'Reviews', data: dist }], height: 80 }] : undefined,
    tables: [{
      title: 'Reviews',
      columns: [{ key: 'author', label: 'Author' }, { key: 'rating', label: 'Rating', align: 'right' }, { key: 'text', label: 'Review' }, { key: 'when', label: 'Date' }, { key: 'status', label: 'Status' }],
      rows: reviews.map((r) => ({ author: r.author, rating: r.rating, text: r.text, when: r.review_time ? new Date(r.review_time).toISOString().slice(0, 10) : null, status: r.owner_answer ? 'answered on Google' : r.replied ? 'replied' : r.reply_draft ? 'draft ready' : 'needs reply' })),
    }],
    view: 'local-reviews',
    extra: { biz, reviews, job, claude: claudeReady(), needs: claudeReady() ? null : needsClaude() },
    source: { name: 'DataForSEO Business Data reviews (task queue) · Claude drafts', fetchedAt: posted ? new Date() : reviews[0]?.fetched_at || new Date(), cost: posted?.cost ?? 0, cached: posted ? !!posted.cached : true },
    computed: 'Reviews come from business_data/google/reviews (task_post, polled with task_get by the dfs_task job). Answered % = reviews with an owner_answer on Google or marked replied here / reviews fetched. Drafts are generated one at a time and saved in content_docs (kind reply); nothing is ever posted to Google from RankHub.',
  };
});

async function listReviews(projectId) {
  return q('SELECT id, review_id, author, rating, text, review_time, owner_answer, reply_draft, replied, fetched_at FROM reviews WHERE project_id = ? ORDER BY review_time DESC, id DESC LIMIT 200', [projectId]);
}

// ---------- local/gbp-agent ----------
registerTool('local/gbp-agent', async ({ req, workspace, project, input }) => {
  if (!project) return needProject();
  const query = req?.query || {};
  const action = input.run ? String(query.action || '') : '';
  const snap = await latestSnapshot(project.id);
  const biz = businessFor(project, query, snap);
  const profile = snap?.data?.profile || null;
  let notice = null;
  if (action === 'post') {
    const topic = String(query.topic || '').trim().slice(0, 500);
    const kind = ['update', 'offer', 'event'].includes(query.post_type) ? query.post_type : 'update';
    if (!topic) notice = 'Give the post a topic.';
    else if (!claudeReady()) return { state: 'needs', message: 'Post drafts need the Claude key.', needs: needsClaude(), view: 'local-gbp-agent', extra: { biz, drafts: await listDrafts(workspace.id, project.id), claude: false } };
    else {
      try {
        const facts = profile ? `Business facts from Google: name ${profile.title}; category ${profile.category || 'n/a'}; area ${profile.address_info?.city || biz.city || 'n/a'}; description: ${String(profile.description || '').slice(0, 600)}` : `Business: ${biz.name}; domain ${biz.domain}; area ${biz.city || locationName(project.location_code)}`;
        const g = await draftThroughGate({
          system: `You write Google Business Profile ${kind} posts for a local business. Rules from Google's posts policy: under 1,500 characters (aim for 400-900), no phone numbers (the Call button carries it), no URLs in the body, no all-caps, one clear call to action at the end (Learn more / Call / Book). Plain, specific, local. No profanity, religion or politics. Return only the post text.`,
          user: `${facts}

Topic for this post: ${topic}`,
          maxTokens: 700,
          postType: kind,
          project,
        });
        const out = g.out;
        await q('INSERT INTO content_docs (workspace_id, project_id, kind, title, body, meta) VALUES (?, ?, "post", ?, ?, ?)', [workspace.id, project.id, `GBP ${kind}: ${topic.slice(0, 120)}`, out.text, JSON.stringify({ post_type: kind, topic, model: out.model, usage: out.usage, qa: { ok: g.ok, failing: g.failing, warnings: g.warnings.map((w) => w.id), retried: g.retried } })]);
        notice = g.ok ? `Draft saved (${out.text.length} characters), passed the publish gate. Copy it into the Business Profile app to publish; RankHub never posts on its own.` : `Draft saved but BLOCKED by the publish gate (${g.failing.join(', ')}): ${g.blocks.map((x) => x.message).join(' ')}`;
      } catch (e) { notice = `Claude: ${e.message}`; }
    }
  }
  const drafts = await listDrafts(workspace.id, project.id);
  return {
    state: drafts.length ? 'ok' : claudeReady() ? 'empty' : 'needs',
    message: notice || (drafts.length ? undefined : claudeReady() ? 'No drafts yet. Describe a post topic below.' : 'Drafting needs the Claude key.'),
    needs: claudeReady() ? undefined : needsClaude(),
    kpis: [
      { label: 'Post drafts', value: drafts.filter((d) => d.kind === 'post').length, sub: 'saved in My Content' },
      { label: 'Reply drafts', value: drafts.filter((d) => d.kind === 'reply').length, sub: 'from Review Management' },
      { label: 'Profile snapshot', value: profile ? 'yes' : 'no', sub: profile ? `fetched ${new Date(snap.fetchedAt).toISOString().slice(0, 10)}` : 'facts come from the project only' },
      { label: 'Claude', value: claudeReady() ? 'connected' : 'missing', sub: config.anthropicModel },
    ],
    tables: [{ title: 'Drafts', columns: [{ key: 'created', label: 'Created' }, { key: 'kind', label: 'Kind' }, { key: 'title', label: 'Title' }, { key: 'chars', label: 'Chars', align: 'right' }, { key: 'gate', label: 'Publish gate' }], rows: drafts.map((d) => { const qa = parseJson(d.meta)?.qa; return { created: new Date(d.created_at).toISOString().slice(0, 16).replace('T', ' '), kind: d.kind, title: d.title, chars: (d.body || '').length, gate: qa ? (qa.ok ? 'passed' : `blocked: ${(qa.failing || []).join(', ')}`) : 'not checked' }; }) }],
    view: 'local-gbp-agent',
    extra: { biz, drafts, claude: claudeReady() },
    source: { name: 'Claude API (drafts) · RankHub database', fetchedAt: new Date(), cost: 0, cached: false },
    computed: 'Every draft is one Claude call with the profile snapshot as the only source of facts; the system prompt carries the brand rules (no profanity, religion, politics) and Google\'s post rules (no phone number, no URL in the body). Drafts are stored in content_docs; publishing is a manual step in the Business Profile app.',
  };
});

async function listDrafts(workspaceId, projectId) {
  return q('SELECT id, kind, title, body, meta, created_at FROM content_docs WHERE workspace_id = ? AND project_id = ? AND kind IN ("post", "reply") ORDER BY id DESC LIMIT 50', [workspaceId, projectId]);
}

// ---------- local/map-rank ----------
// One Maps grid: n x n serp/google/maps/live/advanced calls around biz.lat/lon. Shared by the page's Run
// button and the weekly map_rank_schedule job (G104). Returns { grid, cost, cachedAll } or { needs }.
export async function runGrid({ dfs, biz, keyword, n, radiusKm }) {
  const { points } = gridPoints({ lat: biz.lat, lon: biz.lon }, n, radiusKm);
  const cells = [];
  let cost = 0;
  let cachedAll = true;
  for (const pt of points) {
    let cell = { row: pt.row, col: pt.col, lat: pt.lat, lon: pt.lon, position: null, total: 0, top: [] };
    try {
      const r = await dfs.call('serp/google/maps/live/advanced', { keyword, location_coordinate: `${pt.lat},${pt.lon},15z`, language_code: 'en', depth: 20, search_this_area: false }, { ttlDays: 1 });
      cost += r.cost;
      cachedAll = cachedAll && r.cached;
      const items = (r.result?.[0]?.items || []).filter((it) => it.type === 'maps_search');
      cell.total = items.length;
      const row = (it) => ({ title: it.title, rank: it.rank_group, domain: it.domain, cid: it.cid || null, rating: it.rating?.value ?? null, votes: it.rating?.votes_count ?? null });
      cell.top = items.slice(0, 3).map(row);
      cell.results = items.slice(0, 20).map(row); // full list (lane 9): share of voice per grid counts ranks 4-20 too
      const wantName = normalizeName(biz.name);
      const hit = items.find((it) => (biz.cid && it.cid === biz.cid) || (biz.domain && stripWww(it.domain) === biz.domain) || (wantName && normalizeName(it.title) === wantName));
      cell.position = hit ? hit.rank_group : null;
      cell.matchedBy = hit ? (biz.cid && hit.cid === biz.cid ? 'cid' : biz.domain && stripWww(hit.domain) === biz.domain ? 'domain' : 'name') : null;
      if (r.noResults) cell.note = 'no results (40102)';
    } catch (e) {
      const nd = dfsNeeds(e);
      if (nd && !cells.length) return { needs: nd };
      cell.note = e.message;
    }
    cells.push(cell);
  }
  cost = Math.round(cost * 1e6) / 1e6;
  const grid = { n, radiusKm, keyword, center: { lat: biz.lat, lon: biz.lon }, cells, matchedBy: biz.cid ? 'cid' : biz.domain ? 'domain' : 'name', runAt: new Date().toISOString() };
  return { grid, cost, cachedAll };
}

registerTool('local/map-rank', async ({ req, workspace, project, dfs, input }) => {
  if (!project) return needProject();
  const query = req?.query || {};
  const action = input.run ? String(query.action || '') : '';
  const snap = await latestSnapshot(project.id);
  const biz = businessFor(project, query, snap);
  const n = Math.max(3, Math.min(7, Number(query.grid || 5) || 5)); // 5x5 default, 3x3 is the cheaper option
  const radiusKm = Math.max(0.5, Math.min(25, Number(query.radius || 2) || 2));
  const unit = PRICE_ESTIMATE['serp/google/maps/live/advanced'];
  const estimate = Math.round(n * n * unit * 10000) / 10000;
  const runs = await q('SELECT id, keyword, grid, run_at, cost FROM map_rank_runs WHERE project_id = ? ORDER BY id DESC LIMIT 60', [project.id]);
  // One tab per keyword that has a stored run (newest first); a tab opens that keyword's latest grid.
  const kwSeen = [];
  for (const r of runs) if (!kwSeen.some((k) => k.toLowerCase() === r.keyword.toLowerCase())) kwSeen.push(r.keyword);
  const kwTabs = kwSeen.slice(0, 10).map((k) => ({ key: k.toLowerCase().slice(0, 40), label: k, count: runs.filter((r) => r.keyword.toLowerCase() === k.toLowerCase()).length }));
  const tabRun = input.tab && !input.keyword ? runs.find((r) => r.keyword.toLowerCase().slice(0, 40) === input.tab) : null;
  const keyword = input.keyword || tabRun?.keyword || '';
  const runRows = runs.map((r) => { const g = parseJson(r.grid) || {}; const pos = (g.cells || []).map((c) => c.position).filter((x) => x != null); return { id: r.id, keyword: r.keyword, when: new Date(r.run_at).toISOString().slice(0, 16).replace('T', ' '), grid: `${g.n}x${g.n} · ${g.radiusKm} km`, ranked: `${pos.length}/${(g.cells || []).length}`, avg: pos.length ? Math.round((pos.reduce((a, b) => a + b, 0) / pos.length) * 10) / 10 : null, top3: pos.filter((p) => p <= 3).length, cost: Number(r.cost) }; });
  // History of the open keyword: one point per stored grid run, oldest first ($0, read from map_rank_runs).
  const kwHist = keyword ? runRows.filter((r) => r.keyword.toLowerCase() === keyword.toLowerCase()).slice().reverse() : [];
  const histCharts = kwHist.length ? [{ id: 'mr-history', type: 'line', title: `"${keyword}" over ${kwHist.length} grid run(s)`, labels: kwHist.map((r) => r.when.slice(0, 10)), datasets: [{ label: 'Avg position (ranked cells)', data: kwHist.map((r) => r.avg) }, { label: 'Top-3 cells', data: kwHist.map((r) => r.top3) }], options: { spanGaps: true }, note: kwHist.length < 2 ? 'One run so far; the line needs a second run (the weekly schedule adds one per week).' : 'Avg position is over the cells where the business ranked; Top-3 cells counts them. Grid sizes can differ between runs (see the table).' }] : undefined;
  const base = { view: 'local-map-rank', charts: histCharts, tabs: kwTabs.length ? kwTabs : undefined, extra: { biz, n, radiusKm, keyword, estimate, unit, duration: gridDuration(n), durations: { 3: gridDuration(3), 5: gridDuration(5), 7: gridDuration(7) }, runs: runRows, grid: null, rk: newRk() }, tables: [{ title: 'Previous grid runs', columns: [{ key: 'when', label: 'Run (UTC)' }, { key: 'keyword', label: 'Keyword' }, { key: 'grid', label: 'Grid' }, { key: 'ranked', label: 'Ranked cells' }, { key: 'avg', label: 'Avg position', align: 'right' }, { key: 'top3', label: 'Top-3 cells', align: 'right' }, { key: 'cost', label: 'Cost', align: 'right', kind: 'usd' }], rows: runRows }] };
  const computed = `Grid: ${n}x${n} points, ${radiusKm} km from the centre to the outer row; latitude step = km / 110.574, longitude step = km / (111.32 x cos(lat)). Each point is one serp/google/maps/live/advanced call with location_coordinate "lat,lon,15z" and search_this_area:false (with it on, most off-centre points return 40102 "no results"). Position = rank_group of the first maps_search item whose cid, domain or normalised title matches the business; blank = not in the top 20. Price shown before running = points x $${unit} (DataForSEO list price); the actual cost is read from the response.`;

  // BUG-008: a queued grid (Run redirects here with ?mr_job=). Read-only: shows the job, or its stored run once done.
  if (query.mr_job && action !== 'run') {
    const st = await gridJobStatus(query.mr_job, { workspaceId: workspace.id, projectId: project.id });
    if (st) return gridJobVm(st, { base, computed, req, project });
  }
  if (!biz.lat || !biz.lon) return { ...base, state: 'needs', message: 'No centre point. Add lat/lon to the project settings or pass ?lat=&lon= once; city centres are known for Lexington, Richmond and Louisville.', needs: { what: 'business coordinates (lat, lon)', how: 'Fetch the GBP profile on GBP Optimization (it carries latitude/longitude) or set them in project settings.' }, computed };
  if (tabRun && !query.view_run && action !== 'run') { const g = parseJson(tabRun.grid); return { ...base, state: 'ok', extra: { ...base.extra, keyword, n: g?.n || n, radiusKm: g?.radiusKm || radiusKm, grid: g, viewing: tabRun.id }, kpis: gridKpis(g), tables: [...base.tables, compTable(g)], computed, source: { name: 'DataForSEO Maps SERP (stored run)', fetchedAt: tabRun.run_at, cost: Number(tabRun.cost), cached: true } }; }
  if (!keyword) return { ...base, state: runs.length ? 'ok' : 'empty', message: runs.length ? undefined : 'Enter a keyword (e.g. "roof repair") and run. The price is shown before anything is spent.', computed, source: { name: 'RankHub database', fetchedAt: new Date(), cost: 0, cached: true } };

  // View a stored run
  if (query.view_run) {
    const r = runs.find((x) => String(x.id) === String(query.view_run));
    if (r) { const g = parseJson(r.grid); return { ...base, state: 'ok', extra: { ...base.extra, grid: g, viewing: r.id }, kpis: gridKpis(g), tables: [...base.tables, compTable(g)], computed, source: { name: 'DataForSEO Maps SERP (stored run)', fetchedAt: r.run_at, cost: Number(r.cost), cached: true } }; }
  }

  if (action !== 'run') {
    return { ...base, state: 'empty', message: `Ready: ${n}x${n} = ${n * n} Maps calls for "${keyword}"${priceHint(estimate, req.auth, { bare: true, sep: ', ', prefix: 'estimated' })}, run time ${gridDuration(n).text}. Confirm below to spend it.`, kpis: [{ label: 'Points', value: n * n, sub: `${n}x${n}, ${radiusKm} km radius` }, ...(showPrices(req.auth) ? [{ label: 'Estimated cost', value: `$${estimate.toFixed(4)}`, sub: `$${unit} per call` }] : []), { label: 'Centre', value: `${biz.lat}, ${biz.lon}`, sub: biz.latLonSource || '' }, { label: 'Match by', value: biz.cid ? 'CID' : biz.domain ? 'domain' : 'name', sub: biz.cid || biz.domain || biz.name }], computed, source: { name: 'not fetched (confirm to run)', fetchedAt: null, cost: 0 } };
  }

  // BUG-008: the grid runs as a background job (a 5x5 grid outlasts the proxy timeout). The same Run (same rk from the
  // form) always maps to the same job, so a retry, double click or resubmit never pays twice. A browser form post is
  // redirected to the read-only job view, which polls until the run is stored.
  const queued = await queueGridRun({ workspaceId: workspace.id, projectId: project.id, keyword, n, radiusKm, biz, rk: query.rk });
  const st = await gridJobStatus(queued.jobId, { workspaceId: workspace.id, projectId: project.id });
  return { ...(await gridJobVm(st, { base, computed, req, project, reused: queued.reused })), redirect: `/local/map-rank?project=${project.id}&keyword=${encodeURIComponent(keyword)}&mr_job=${queued.jobId}` };
});

// The page for one queued grid job: waiting (polls), stored (the run itself), needs (credential / cap) or failed.
async function gridJobVm(st, { base, computed, req, project, reused = false }) {
  if (st.state === 'done' && st.runId) {
    const r = await one('SELECT id, keyword, grid, run_at, cost FROM map_rank_runs WHERE id = ? AND project_id = ?', [st.runId, project.id]);
    const g = r ? parseJson(r.grid) : null;
    if (g) {
      return { ...base, state: 'ok',
        message: `Grid run #${r.id} stored (background job #${st.jobId}). ${showPrices(req.auth) ? `Actual cost $${Number(st.cost || 0).toFixed(4)}` : 'Done'}${st.cached ? ' (all points from cache)' : ''}.${reused ? ' This Run was already done, so nothing was spent again.' : ''}`,
        extra: { ...base.extra, keyword: r.keyword, n: g.n || base.extra.n, radiusKm: g.radiusKm || base.extra.radiusKm, grid: g, viewing: r.id, pending: { jobId: st.jobId, state: 'done', runId: r.id } },
        kpis: gridKpis(g), tables: [...base.tables, compTable(g)], computed,
        source: { name: 'DataForSEO Maps SERP', fetchedAt: r.run_at, cost: Number(r.cost), cached: !!st.cached } };
    }
  }
  if (st.state === 'done' && st.needs) return { ...base, state: st.needs.state || 'needs', message: st.needs.message, extra: { ...base.extra, pending: { jobId: st.jobId, state: 'done' } }, computed };
  if (st.state === 'done' || st.state === 'failed') {
    return { ...base, state: 'error', message: `Grid job #${st.jobId} did not store a run: ${st.error || 'unknown error'}. Reloading never charges again; press Run grid to try once more (cells fetched today come from the cache).`, extra: { ...base.extra, pending: { jobId: st.jobId, state: st.state } }, computed };
  }
  const poll = `/local/map-rank?project=${project.id}&mr_job=${st.jobId}`;
  return { ...base, state: 'ok',
    message: `Grid "${st.keyword}" (${st.n}x${st.n}) is queued as background job #${st.jobId} (${st.state}). It starts within a minute; this page updates by itself when the grid is stored. Reloading or pressing Run again for this request never pays twice.`,
    extra: { ...base.extra, keyword: st.keyword, pending: { jobId: st.jobId, state: st.state, pollUrl: `${poll}&format=json`, doneUrl: poll } },
    computed, source: { name: 'DataForSEO Maps SERP (queued job)', fetchedAt: null, cost: 0 } };
}


// Who holds the top-3 spots across the grid (Semrush Map Rank Tracker shows the same competitor view).
export function gridCompetitors(g) {
  const cells = g?.cells || [];
  const m = new Map();
  for (const c of cells) {
    for (const t of c.top || []) {
      if (!t?.title) continue;
      const key = (t.domain || t.title).toLowerCase();
      const e = m.get(key) || { name: t.title, domain: t.domain || '', cells: 0, rankSum: 0, rating: null, votes: null };
      e.cells += 1; e.rankSum += Number(t.rank) || 0;
      if (t.rating != null) e.rating = t.rating;
      if (t.votes != null) e.votes = t.votes;
      m.set(key, e);
    }
  }
  const total = cells.length || 1;
  return [...m.values()].sort((a, b) => b.cells - a.cells || a.rankSum - b.rankSum).slice(0, 15).map((e) => ({ name: e.name, domain: e.domain, cells: e.cells, share: `${Math.round((e.cells / total) * 100)}%`, avgRank: Math.round((e.rankSum / e.cells) * 10) / 10, rating: e.rating, votes: e.votes }));
}

function compTable(g) {
  return { title: 'Who holds the top 3 across the grid', columns: [{ key: 'name', label: 'Business' }, { key: 'domain', label: 'Domain' }, { key: 'cells', label: 'Cells in top 3', align: 'right' }, { key: 'share', label: 'Share of grid', align: 'right' }, { key: 'avgRank', label: 'Avg rank there', align: 'right' }, { key: 'rating', label: 'Rating', align: 'right' }, { key: 'votes', label: 'Reviews', align: 'right' }], rows: gridCompetitors(g) };
}

export function gridKpis(g) {
  const pos = (g?.cells || []).map((c) => c.position).filter((x) => x != null);
  const total = (g?.cells || []).length;
  return [
    { label: 'Average position', value: pos.length ? Math.round((pos.reduce((a, b) => a + b, 0) / pos.length) * 10) / 10 : '—', sub: `${pos.length} of ${total} cells ranked` },
    { label: 'Top-3 cells', value: pos.filter((p) => p <= 3).length, sub: `${total ? Math.round((pos.filter((p) => p <= 3).length / total) * 100) : 0}% of the grid` },
    { label: 'Visibility index', value: total ? `${Math.round((pos.reduce((a, p) => a + 1 / p, 0) / total) * 1000) / 10}%` : '—', sub: 'our formula: mean of 1/position over ALL cells (not found = 0). Semrush Share of Voice uses an unpublished weighting, so the numbers differ' },
    { label: 'Not found', value: total - pos.length, sub: 'cells where the business is outside the top 20' },
    { label: 'Keyword', value: g?.keyword || '—', sub: `${g?.n}x${g?.n} · ${g?.radiusKm} km · matched by ${g?.matchedBy}` },
  ];
}

// ---------- Map Rank: tag view, weekly schedule, share link (gap G104) ----------
// Wraps the handler above. Two extra tabs: "Tags" groups the latest stored grid of each keyword by tag
// (tags come from the schedule row and from the same keyword in Position Tracking), and "Schedule & share"
// lists weekly schedules (owner opt-in, priced per run and per month), a month-to-date spend meter and the
// read-only share link. Neither tab calls DataForSEO.
export const MAP_RANK_TABS = [{ key: 'by-tag', label: 'Tags' }, { key: 'schedule-share', label: 'Schedule & share' }];
export const WEEKS_PER_MONTH = 52 / 12;
const MAPS_UNIT = () => PRICE_ESTIMATE['serp/google/maps/live/advanced'];
export function gridPrice(n) { return Math.round(n * n * MAPS_UNIT() * 10000) / 10000; }

export function gridSummary(g) {
  const cells = g?.cells || [];
  const pos = cells.map((c) => c.position).filter((x) => x != null);
  return {
    ranked: pos.length, total: cells.length,
    avg: pos.length ? Math.round((pos.reduce((a, b) => a + b, 0) / pos.length) * 10) / 10 : null,
    top3: pos.filter((p) => p <= 3).length,
    visibility: cells.length ? Math.round((pos.reduce((a, p) => a + 1 / p, 0) / cells.length) * 1000) / 10 : null,
  };
}

// Latest stored grid per keyword with its tags. tagsByKeyword: Map(lower keyword -> Set(tags)).
export async function mapRankKeywordRows(projectId) {
  const runs = await q('SELECT id, keyword, grid, run_at, cost FROM map_rank_runs WHERE project_id = ? ORDER BY id DESC LIMIT 400', [projectId]);
  const scheds = await q('SELECT keyword, tags FROM map_rank_schedules WHERE project_id = ?', [projectId]);
  const kws = await q('SELECT keyword, tags FROM keywords WHERE project_id = ? AND tags IS NOT NULL', [projectId]);
  const tags = new Map();
  const addTags = (kw, str) => { const k = String(kw).toLowerCase(); const set = tags.get(k) || new Set(); for (const t of String(str || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)) set.add(t); tags.set(k, set); };
  for (const r of scheds) addTags(r.keyword, r.tags);
  for (const r of kws) addTags(r.keyword, r.tags);
  const latest = new Map();
  for (const r of runs) if (!latest.has(r.keyword.toLowerCase())) latest.set(r.keyword.toLowerCase(), r);
  return [...latest.values()].map((r) => {
    const g = parseJson(r.grid) || {};
    const sm = gridSummary(g);
    const t = [...(tags.get(r.keyword.toLowerCase()) || [])];
    return { keyword: r.keyword, tags: t, tagText: t.join(', ') || '(untagged)', runId: r.id, when: new Date(r.run_at).toISOString().slice(0, 10), grid: `${g.n}x${g.n} · ${g.radiusKm} km`, gridData: g, ...sm, rankedText: `${sm.ranked}/${sm.total}`, runs: runs.filter((x) => x.keyword.toLowerCase() === r.keyword.toLowerCase()).length };
  });
}

export function tagRollup(rows) {
  const m = new Map();
  for (const r of rows) for (const t of r.tags.length ? r.tags : ['(untagged)']) {
    const e = m.get(t) || { tag: t, keywords: 0, cells: 0, ranked: 0, top3: 0, avgs: [], vis: [] };
    e.keywords++; e.cells += r.total; e.ranked += r.ranked; e.top3 += r.top3;
    if (r.avg != null) e.avgs.push(r.avg);
    if (r.visibility != null) e.vis.push(r.visibility);
    m.set(t, e);
  }
  const mean = (a) => (a.length ? Math.round((a.reduce((x, y) => x + y, 0) / a.length) * 10) / 10 : null);
  return [...m.values()].map((e) => ({ tag: e.tag, keywords: e.keywords, rankedCells: `${e.ranked}/${e.cells}`, top3: e.top3, top3Share: e.cells ? `${Math.round((e.top3 / e.cells) * 100)}%` : null, avgPosition: mean(e.avgs), visibility: mean(e.vis) })).sort((a, b) => b.keywords - a.keywords);
}

const mapRankBase = getTool('local/map-rank');
registerTool('local/map-rank', async (ctx) => {
  const { input, project, workspace, user, req } = ctx;
  const myTabs = project ? MAP_RANK_TABS.map((t) => ({ ...t, href: `/local/map-rank?project=${project.id}&tab=${t.key}` })) : [];
  if (!project || !['by-tag', 'schedule-share'].includes(input.tab)) {
    const vm = await mapRankBase.handler(ctx);
    if (project && vm && vm.state !== 'needs') vm.tabs = [...(vm.tabs || []), ...myTabs];
    return vm;
  }
  const runs = await q('SELECT keyword FROM map_rank_runs WHERE project_id = ? ORDER BY id DESC LIMIT 60', [project.id]);
  const kwTabs = [];
  for (const r of runs) if (!kwTabs.some((k) => k.label.toLowerCase() === r.keyword.toLowerCase()) && kwTabs.length < 10) kwTabs.push({ key: r.keyword.toLowerCase().slice(0, 40), label: r.keyword });
  const tabs = [...kwTabs, ...myTabs];
  const rows = await mapRankKeywordRows(project.id);
  const src = { name: 'RankHub database (stored Maps grids)', fetchedAt: new Date(), cost: 0, cached: true };
  if (input.tab === 'by-tag') {
    const tagRows = tagRollup(rows);
    const computed = 'Each keyword uses its latest stored grid. Tags come from the weekly schedule row and from the same keyword in Position Tracking (comma separated); a keyword with several tags counts in each. Avg position = mean of the keywords\' average ranked-cell position; visibility = mean of each grid\'s index (mean of 1/position over all cells, not found = 0). No API call.';
    if (!rows.length) return { view: 'local-map-rank', tabs, state: 'empty', message: 'No stored grids yet. Run a grid first; tags come from Position Tracking keywords and schedules.', extra: { mode: 'by-tag' }, source: src, computed };
    return {
      view: 'local-map-rank', tabs, state: 'ok', extra: { mode: 'by-tag' },
      kpis: [{ label: 'Keywords with a grid', value: rows.length }, { label: 'Tags', value: tagRows.filter((t) => t.tag !== '(untagged)').length }, { label: 'Untagged keywords', value: rows.filter((r) => !r.tags.length).length, sub: 'tag them in Position Tracking or on a schedule' }],
      tables: [
        { title: 'By tag', columns: [{ key: 'tag', label: 'Tag' }, { key: 'keywords', label: 'Keywords', align: 'right' }, { key: 'rankedCells', label: 'Ranked cells', align: 'right' }, { key: 'top3', label: 'Top-3 cells', align: 'right' }, { key: 'top3Share', label: 'Top-3 share', align: 'right' }, { key: 'avgPosition', label: 'Avg position', align: 'right' }, { key: 'visibility', label: 'Visibility index %', align: 'right' }], rows: tagRows },
        { title: 'Keywords (latest grid each)', columns: [{ key: 'keyword', label: 'Keyword', link: 'href' }, { key: 'tagText', label: 'Tags' }, { key: 'when', label: 'Latest run' }, { key: 'grid', label: 'Grid' }, { key: 'rankedText', label: 'Ranked cells', align: 'right' }, { key: 'avg', label: 'Avg position', align: 'right' }, { key: 'top3', label: 'Top-3 cells', align: 'right' }, { key: 'visibility', label: 'Visibility %', align: 'right' }, { key: 'runs', label: 'Runs stored', align: 'right' }], rows: rows.map((r) => ({ ...r, href: `/local/map-rank?project=${project.id}&keyword=${encodeURIComponent(r.keyword)}&view_run=${r.runId}` })) },
      ],
      source: src, computed,
    };
  }
  // schedule-share
  const scheds = await q('SELECT * FROM map_rank_schedules WHERE project_id = ? AND workspace_id = ? ORDER BY id DESC', [project.id, workspace.id]);
  const spent = await one('SELECT COALESCE(SUM(cost), 0) AS c, COUNT(*) AS n FROM map_rank_runs WHERE project_id = ? AND run_at >= DATE_FORMAT(NOW(), "%Y-%m-01")', [project.id]);
  const active = scheds.filter((x) => x.active);
  const monthly = Math.round(active.reduce((n, x) => n + Number(x.est_cost) * WEEKS_PER_MONTH, 0) * 10000) / 10000;
  const share = await activeShare(workspace.id, 'maprank', project.id);
  const newShare = String(req?.query?.new_share || '');
  const snap = await latestSnapshot(project.id);
  const biz = businessFor(project, {}, snap);
  const isOwner = (user?.role || 'owner') === 'owner';
  const schedRows = scheds.map((x) => ({ id: x.id, keyword: x.keyword, tags: x.tags, grid: `${x.grid_n}x${x.grid_n} · ${Number(x.radius_km)} km`, perRun: Number(x.est_cost), perMonth: Math.round(Number(x.est_cost) * WEEKS_PER_MONTH * 10000) / 10000, next: x.active && x.next_run_at ? new Date(x.next_run_at).toISOString().slice(0, 16).replace('T', ' ') : '—', last: x.last_run_id ? `#${x.last_run_id}` : '—', status: x.active ? 'weekly' : 'paused',
    actions: isOwner ? [{ label: x.active ? 'Pause' : 'Resume', href: `/x/map-rank/schedules/${x.id}/${x.active ? 'pause' : 'resume'}`, method: 'post', body: { project: project.id } }, { label: 'Delete', href: `/x/map-rank/schedules/${x.id}/delete`, method: 'post', body: { project: project.id } }] : [] }));
  return {
    view: 'local-map-rank', tabs, state: 'ok',
    extra: { mode: 'schedule-share', isOwner, share: share ? { path: newShare && (await isLiveShare(workspace.id, 'maprank', project.id, newShare)) ? sharePath('maprank', newShare) : null, hint: share.token_hint, createdAt: share.created_at } : null, unit: MAPS_UNIT(), prices: [3, 5, 7].map((n) => ({ n, perRun: gridPrice(n), perMonth: Math.round(gridPrice(n) * WEEKS_PER_MONTH * 10000) / 10000 })), biz, keywords: rows.map((r) => r.keyword), flash: req?.query?.op || null },
    kpis: [
      ...(showPrices(req.auth) ? [{ label: 'Map Rank spend this month', value: `$${Number(spent.c).toFixed(4)}`, sub: `${spent.n} grid run(s) since the 1st (actual cost from the responses)` }] : []),
      { label: 'Weekly schedules', value: active.length, sub: `${scheds.length - active.length} paused` },
      ...(showPrices(req.auth) ? [{ label: 'Scheduled per month', value: `$${monthly.toFixed(4)}`, sub: `list price x ${WEEKS_PER_MONTH.toFixed(2)} weeks; cached cells cost $0` }] : []),
      { label: 'Share link', value: share ? 'on' : 'off', sub: share ? 'read-only, revocable' : 'not shared' },
    ],
    tables: [{ title: `Weekly schedules (${scheds.length})`, columns: [{ key: 'keyword', label: 'Keyword' }, { key: 'tags', label: 'Tags' }, { key: 'grid', label: 'Grid' }, { key: 'perRun', label: 'Per run', align: 'right', kind: 'usd' }, { key: 'perMonth', label: 'Per month', align: 'right', kind: 'usd' }, { key: 'status', label: 'Status' }, { key: 'next', label: 'Next run (UTC)' }, { key: 'last', label: 'Last run' }, { key: 'actions', label: '', kind: 'actions' }], rows: schedRows, note: scheds.length ? 'Each run stores a normal grid run (it shows in the keyword tabs and history). Paused schedules do not spend.' : 'No schedule yet. Only the workspace owner can create one.' }],
    source: src,
    computed: `Per run = grid points x $${MAPS_UNIT()} (DataForSEO list price for serp/google/maps/live/advanced); per month = per run x 52/12. The month-to-date meter sums the actual cost stored on each grid run of this project since the 1st (UTC). A schedule runs through the job queue once every 7 days; a plan cap or missing credential skips that week without spending.`,
  };
});

// ---------- local/listings (NAP checker) ----------
// BUG-036: DataForSEO answers 40101 intermittently on this endpoint; retry that code once before giving up.
export async function listingSerp(dfs, task) {
  try { return await dfs.call('serp/google/organic/live/regular', task, { ttlDays: 7 }); } catch (e) {
    if (Number(e?.code) !== 40101 && !/\b40101\b/.test(String(e?.message || ''))) throw e;
    return dfs.call('serp/google/organic/live/regular', task, { ttlDays: 7 });
  }
}
registerTool('local/listings', async ({ req, project, dfs, input }) => {
  if (!project) return needProject();
  const query = req?.query || {};
  const action = input.run ? String(query.action || '') : '';
  const snap = await latestSnapshot(project.id);
  const biz = businessFor(project, query, snap);
  const last = await one('SELECT id, run_at, results FROM listing_checks WHERE project_id = ? ORDER BY id DESC LIMIT 1', [project.id]);
  let check = last ? parseJson(last.results) : null;
  let fetchedAt = last?.run_at || null;
  let cost = 0;
  let cached = true;
  let notice = null;
  if (action === 'check') {
    if (!biz.name) notice = 'Enter the business name.';
    else {
      try {
        const queries = [`"${biz.name}" ${biz.phone || ''}`.trim(), `"${biz.name}" ${biz.city || locationName(project.location_code).replace(/ KY$/, '')} reviews`];
        const items = [];
        for (const kw of queries) {
          const r = await listingSerp(dfs, { keyword: kw, location_code: project.location_code, language_code: 'en', depth: 20 });
          cost += r.cost;
          cached = cached && r.cached;
          for (const it of r.result?.[0]?.items || []) if (it.type === 'organic') items.push({ domain: it.domain, url: it.url, goto_url: it.goto_url, url_exact: it.url_exact, title: it.title, description: it.description, query: kw });
        }
        const nap = napCheck(items, biz);
        // D-473: one request per matched directory turns its goto link into the listing page before it is saved.
        nap.rows = await resolveListingRows(nap.rows);
        check = { ...nap, business: { name: biz.name, phone: biz.phone, address: biz.address }, queries, serpItems: items.length };
        await q('INSERT INTO listing_checks (project_id, results) VALUES (?, ?)', [project.id, JSON.stringify(check)]);
        fetchedAt = new Date();
        notice = `Checked ${queries.length} SERPs (${items.length} organic results) against ${DIRECTORIES.length} directories.`;
      } catch (e) { const n = dfsNeeds(e); if (n) return { ...n, view: 'local-listings', extra: { biz, check } }; notice = e.message; }
    }
  }
  // Save or clear the known listing URL of one directory (POST only, $0).
  if (req?.method === 'POST' && (query.action === 'save_url' || query.action === 'clear_url')) {
    const dir = DIRECTORIES.find((d) => d.domain === String(query.directory || ''));
    const url = String(query.listing_url || '').trim();
    if (!dir) notice = 'Pick a directory from the list.';
    else if (query.action === 'clear_url') { await q('DELETE FROM listing_urls WHERE project_id = ? AND directory = ?', [project.id, dir.domain]); notice = `Cleared the saved ${dir.name} URL.`; }
    else if (!/^https?:\/\/\S+$/i.test(url) || !(new URL(url).hostname.replace(/^www\./, '') === dir.domain || new URL(url).hostname.endsWith(`.${dir.domain}`))) notice = `That URL is not on ${dir.domain}.`;
    else { await q('INSERT INTO listing_urls (project_id, directory, url) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE url = VALUES(url), updated_at = NOW()', [project.id, dir.domain, url.slice(0, 500)]); notice = `Saved the ${dir.name} listing URL. Press Verify pages to read it.`; }
  }
  const saved = await q('SELECT directory, url, updated_at FROM listing_urls WHERE project_id = ?', [project.id]).catch(() => []);
  if (check || saved.length) check = { ...(check || { summary: { checked: DIRECTORIES.length, found: 0, match: 0, mismatch: 0 }, serpItems: 0, queries: [] }), rows: mergeSavedListings(check?.rows, saved) };
  if (check && saved.length) check.summary = { ...check.summary, found: check.rows.filter((r) => r.found).length };
  if (action === 'verify' && check?.rows?.length) {
    const verified = await verifyListingPages(check.rows, { name: biz.name || check.business?.name, phone: biz.phone || check.business?.phone, address: biz.address || check.business?.address });
    check = { ...check, rows: verified, verifiedAt: new Date().toISOString() };
    await q('INSERT INTO listing_checks (project_id, results) VALUES (?, ?)', [project.id, JSON.stringify(check)]);
    fetchedAt = new Date();
    const fetched = verified.filter((r) => r.page?.checked).length;
    notice = `Fetched ${fetched} of ${verified.filter((r) => r.found).length} found listing pages ourselves (free). Directories that block bots stay "page not fetched".`;
  }
  const rows = (check?.rows || []).map((r) => { const cat = DIRECTORIES.find((d) => d.domain === r.domain); return { ...r, site: siteStatus(r), signup: cat?.signup || null, tier: cat?.tier ?? null, cost: cat?.cost || null, addressNeed: cat?.address || null }; });
  const listedCount = rows.filter((r) => r.found).length;
  const profiles = await q('SELECT name, type, url FROM assets WHERE type IN ("facebook", "instagram", "linkedin", "tiktok", "youtube", "gbp", "etsy") AND url IS NOT NULL AND url <> "" AND status_flag = "active" ORDER BY type, name').catch(() => []);
  const paged = rows.filter((r) => r.page?.checked);
  const citation = paged.length ? Math.round((paged.filter((r) => r.page.status === 'page match').length / paged.length) * 100) : null;
  return {
    state: check ? 'ok' : 'empty',
    message: notice || (check ? undefined : 'No check yet. Confirm the name and phone below and run the check (2 organic SERP calls' + priceText(req.auth, ', about $0.004') + ').'),
    kpis: [
      { label: 'Directories found', value: check ? check.summary.found : '—', sub: `of ${DIRECTORIES.length} checked` },
      { label: 'NAP matches', value: check ? check.summary.match : '—', sub: 'name + phone visible and equal' },
      { label: 'Mismatches', value: check ? check.summary.mismatch : '—', sub: 'wrong phone or name variant' },
      { label: 'SERP results scanned', value: check ? check.serpItems : '—', sub: check ? `${check.queries.length} queries` : '' },
      { label: 'Citation consistency', value: citation == null ? '—' : `${citation}%`, sub: paged.length ? `${paged.filter((r) => r.page.status === 'page match').length} of ${paged.length} fetched pages match` : 'run "Verify pages" to read the listing pages' },
      { label: 'Overall assessment', value: check ? listingAssessment(check.summary).assessment : '—', sub: check ? `${listingAssessment(check.summary).toFix} of ${DIRECTORIES.length} listings missing or wrong` : 'Poor / Fair / Good from the share to fix' },
    ],
    tables: [{
      title: `Directories (${DIRECTORIES.length}; ${listedCount} with a listing)`,
      columns: [{ key: 'directory', label: 'Directory' }, { key: 'tier', label: 'Tier', align: 'right', kind: 'int' }, { key: 'site', label: 'Status' }, { key: 'source', label: 'Found via' }, { key: 'status', label: 'Snippet status', hidden: true }, { key: 'page', label: 'Page check' }, { key: 'title', label: 'Listing', link: 'url' }, { key: 'signup', label: 'Claim / sign up', link: 'signup' }, { key: 'detail', label: 'Detail' }],
      rows: rows.map((r) => ({ directory: r.directory, tier: r.tier, site: r.site, source: r.source || '', status: r.status, page: r.page?.status || '', title: r.title || (r.found ? r.url : null), url: exactPageUrl(r), signup: r.found ? null : r.signup, detail: r.page?.detail || r.detail })),
      totals: [{ label: 'Listed', value: listedCount, kind: 'int' }, { label: 'NAP correct', value: rows.filter((r) => r.site === 'listed, NAP correct').length, kind: 'int' }, { label: 'Missing', value: rows.filter((r) => r.site === 'missing').length, kind: 'int' }, { label: 'Saved URLs', value: saved.length, kind: 'int' }],
      note: 'One row per directory. Found via: SERP = Google showed it for your name and phone; saved = a URL you saved below. "missing" means neither, not proof that no listing exists: save the URL when you know one.',
    }],
    view: 'local-listings',
    extra: { biz, check, profiles, canVerify: !!rows.some((r) => r.found && r.url), directories: DIRECTORIES, saved },
    source: { name: 'DataForSEO SERP organic (regular) + own page fetch (Verify pages)', fetchedAt: fetchedAt || new Date(), cost, cached: check ? cached : true },
    computed: 'NAP source of truth: the GBP snapshot (DataForSEO business_data my_business_info) when one exists, else the project settings, else what you type. Verify pages fetches each found directory URL ourselves (no DataForSEO cost, 12 max, 12 s timeout) and reads the visible name, phone and street number; consistency % = fetched pages with name and phone right / pages fetched. Two SERPs: "<name>" <phone> and "<name>" <city> reviews, 20 results each. A directory counts as found when a result domain matches it. Name match = the normalised business name appears in the title or snippet; phone match = the same 10 digits appear; "phone mismatch" = a different phone number is visible. This is a v1 listing check from Google\'s snippets; it never submits or edits a listing.',
  };
});

// =====================================================================================================
// Lane 9 (2026-10-01, handoff gaps 6-8). Wrappers in the same style as the G104 Map Rank wrapper above.
// =====================================================================================================
const isOwnerUser = (user) => (user?.role || 'owner') === 'owner';
const ymdhm = (d) => (d ? new Date(d).toISOString().slice(0, 16).replace('T', ' ') : '—');

// ---------- Gap 6: GBP edit monitor (tab on /local/gbp-optimization) ----------
export const GBP_MONITOR_PRICE = () => PRICE_ESTIMATE['business_data/google/my_business_info/live'];
const GBP_FLASH = { scheduled: 'Weekly profile check saved.', paused: 'Weekly check paused.', resumed: 'Weekly check resumed.', deleted: 'Weekly check deleted.', logged: 'Your edit is logged; matching changes now read "us".', reviewed: 'Change marked as reviewed.', 'not-owner': 'Only the workspace owner can turn the weekly check on or off.', confirm: 'Tick the price confirmation first.', 'no-business': 'Fetch the profile once first so the check knows which business to read.', 'bad-field': 'Pick a field and a date.' };
const gbpOptBase = getTool('local/gbp-optimization');
registerTool('local/gbp-optimization', async (ctx) => {
  const { input, project, user, req } = ctx;
  if (!project) return gbpOptBase.handler(ctx);
  const unreviewed = await one('SELECT COUNT(*) AS n FROM gbp_changes WHERE project_id = ? AND reviewed = 0 AND severity <> "metric"', [project.id]);
  const tabs = [{ key: 'rubric', label: 'Rubric' }, { key: 'edit-monitor', label: 'Edit monitor', count: Number(unreviewed?.n || 0) || undefined }].map((t) => ({ ...t, href: `/local/gbp-optimization?project=${project.id}&tab=${t.key}` }));
  if (input.tab !== 'edit-monitor') {
    const vm = await gbpOptBase.handler(ctx);
    if (vm) vm.tabs = [...(vm.tabs || []), ...tabs];
    return vm;
  }
  const snaps = await q('SELECT id, source, fetched_at, cost FROM gbp_monitor_snapshots WHERE project_id = ? ORDER BY id DESC LIMIT 30', [project.id]);
  const nSnaps = await one('SELECT COUNT(*) AS n FROM gbp_monitor_snapshots WHERE project_id = ?', [project.id]);
  const log = await changeLog(project.id);
  const own = await q('SELECT * FROM gbp_own_changes WHERE project_id = ? ORDER BY changed_at DESC LIMIT 100', [project.id]);
  const sched = await one('SELECT * FROM gbp_monitor_schedules WHERE project_id = ?', [project.id]);
  const price = GBP_MONITOR_PRICE();
  const perMonth = Math.round(price * WEEKS_PER_MONTH * 10000) / 10000;
  const isOwner = isOwnerUser(user);
  const edits = log.filter((c) => c.severity !== 'metric');
  const nap = log.filter((c) => c.severity === 'nap');
  const changeRows = log.map((c) => ({
    id: c.id, detected: ymdhm(c.detected_at), field: c.label, old: c.old_value, new: c.new_value, detail: c.detail, who: c.who,
    flag: c.severity === 'nap' ? 'NAP' : c.severity === 'metric' ? 'metric' : 'edit',
    status: c.severity === 'metric' ? '—' : c.reviewed ? 'reviewed' : c.ours ? 'ours' : 'to review',
    actions: !c.reviewed && c.severity !== 'metric' && !c.ours ? [{ label: 'Mark reviewed', href: `/x/gbp-monitor/changes/${c.id}/reviewed`, method: 'post', body: { project: project.id } }] : [],
  }));
  const schedActions = sched && isOwner ? [{ label: sched.active ? 'Pause' : 'Resume', href: `/x/gbp-monitor/schedule/${sched.active ? 'pause' : 'resume'}`, method: 'post', body: { project: project.id } }, { label: 'Delete', href: '/x/gbp-monitor/schedule/delete', method: 'post', body: { project: project.id } }] : [];
  const computed = `Each my_business_info fetch (Fetch profile on the Rubric tab, or the weekly check) stores a normalized snapshot of ${MONITOR_FIELDS.length} fields: ${MONITOR_FIELDS.map((f) => f.label.toLowerCase()).join(', ')}. Consecutive snapshots are compared field by field (case and spacing ignored; categories and attributes as sets, with what was added and removed). Who made it: "us" only when you logged the same field with "We changed this" between one day before the previous snapshot and the detection (with the logged value matching, letters and digits only, when you gave one); rating and review count move with customer reviews; anything else reads "Google or a user suggestion" and waits for review. Name, address, address visibility and phone changes are flagged red. The service-area field is not in our DataForSEO doc mirror, so it is compared only when the response carries one. The weekly check is one my_business_info call at $${price} list price (about $${perMonth.toFixed(4)} a month); cached responses cost $0. RankHub never edits the Google profile.`;
  return {
    view: 'local-gbp-optimization', tabs, state: snaps.length ? 'ok' : 'empty',
    message: snaps.length ? (snaps.length === 1 && !log.length ? 'One snapshot stored. The change log starts with the next fetch (by hand or the weekly check).' : undefined) : 'No snapshot yet. Fetch the profile on the Rubric tab' + priceText(req.auth, ' (about $0.003)') + '; every fetch from then on is stored and compared with the one before.',
    kpis: [
      { label: 'Snapshots stored', value: Number(nSnaps?.n || 0), sub: snaps[0] ? `latest ${ymdhm(snaps[0].fetched_at)} UTC (${snaps[0].source})` : 'none yet' },
      { label: 'Profile edits detected', value: edits.length, sub: `${edits.filter((c) => !c.reviewed && !c.ours).length} waiting for review` },
      { label: 'Name / address / phone', value: nap.length, sub: nap.length ? 'shown in red below' : 'no NAP change seen' },
      { label: 'Weekly check', value: sched ? (sched.active ? 'on' : 'paused') : 'off', sub: priceText(req.auth, `$${price} per run, about $${perMonth.toFixed(4)} per month`, 'billed through your plan') },
    ],
    tables: [
      { title: 'Change log', columns: [{ key: 'detected', label: 'Detected (UTC)' }, { key: 'flag', label: 'Type' }, { key: 'field', label: 'Field' }, { key: 'old', label: 'Old value' }, { key: 'new', label: 'New value' }, { key: 'detail', label: 'Detail' }, { key: 'who', label: 'Who likely made it' }, { key: 'status', label: 'Status' }, { key: 'actions', label: '', kind: 'actions' }], rows: changeRows, note: 'No change between snapshots yet.' },
      { title: 'Edits we logged ("We changed this")', columns: [{ key: 'when', label: 'Changed (UTC)' }, { key: 'field', label: 'Field' }, { key: 'new_value', label: 'New value' }, { key: 'note', label: 'Note' }], rows: own.map((o) => ({ when: ymdhm(o.changed_at), field: FIELD_BY_ID[o.field]?.label || o.field, new_value: o.new_value, note: o.note })), note: 'Log edits you make in the Business Profile app so the monitor can tell them apart.' },
      { title: 'Snapshots', columns: [{ key: 'id', label: '#', align: 'right' }, { key: 'when', label: 'Fetched (UTC)' }, { key: 'source', label: 'Source' }, { key: 'cost', label: 'Cost', align: 'right', kind: 'usd' }], rows: snaps.map((x) => ({ id: x.id, when: ymdhm(x.fetched_at), source: x.source, cost: Number(x.cost) })) },
      ...(sched ? [{ title: 'Weekly check', columns: [{ key: 'business', label: 'Business' }, { key: 'status', label: 'Status' }, { key: 'perRun', label: 'Per run', align: 'right', kind: 'usd' }, { key: 'next', label: 'Next run (UTC)' }, { key: 'last', label: 'Last run (UTC)' }, { key: 'actions', label: '', kind: 'actions' }], rows: [{ business: sched.cid ? `${sched.business} (CID ${sched.cid})` : sched.business, status: sched.active ? 'weekly' : 'paused', perRun: Number(sched.est_cost), next: sched.active ? ymdhm(sched.next_run_at) : '—', last: ymdhm(sched.last_run_at), actions: schedActions }] }] : []),
    ],
    extra: { mode: 'monitor', napChanges: nap.filter((c) => !c.reviewed).slice(0, 20), fields: MONITOR_FIELDS.filter((f) => !f.metric), sched, isOwner, price, perMonth, flash: GBP_FLASH[req?.query?.op] || null },
    source: { name: 'RankHub database (normalized my_business_info snapshots)', fetchedAt: snaps[0]?.fetched_at || new Date(), cost: 0, cached: true },
    computed,
  };
});

// ---------- Gap 7: Map Rank multi-city grids (tab on /local/map-rank) ----------
export const GRID_TAB = { key: 'grids', label: 'City grids' };
const MR_GRID_FLASH = { added: 'Grid saved (config only, nothing was run).', defaults: 'Default grids added (configs only, nothing was run).', 'defaults-none': 'No default grids for this domain: type a keyword first.', 'defaults-have': 'The default grids are already here.', deleted: 'Grid deleted; its stored runs stay in the history.', scheduled: 'Weekly schedule saved for this grid.', 'not-owner': 'Only the workspace owner can schedule.', confirm: 'Tick the price confirmation to schedule.', invalid: 'Check the label, keyword and coordinates.' };
const gridOf = (row) => ({ id: row.id, label: row.label, city: row.city, lat: Number(row.lat), lon: Number(row.lon), n: Number(row.grid_n), radiusKm: Number(row.radius_km), keyword: row.keyword });

export async function gridRuns(projectId, grid) {
  const sig = gridSignature(grid);
  const rows = await q('SELECT id, keyword, grid, grid_id, run_at, cost FROM map_rank_runs WHERE project_id = ? AND (grid_id = ? OR keyword = ?) ORDER BY id DESC LIMIT 200', [projectId, grid.id || 0, grid.keyword]);
  return rows.map((r) => ({ ...r, g: parseJson(r.grid) || {} })).filter((r) => runSignature(r.g) === sig);
}

const mapRankG104 = getTool('local/map-rank');
registerTool('local/map-rank', async (ctx) => {
  const { input, project, workspace, user, req, dfs } = ctx;
  const gridTab = project ? { ...GRID_TAB, href: `/local/map-rank?project=${project.id}&tab=grids` } : null;
  if (!project || input.tab !== 'grids') {
    const vm = await mapRankG104.handler(ctx);
    if (project && vm) vm.tabs = [...(vm.tabs || []), gridTab]; // grids carry their own centre, so the tab shows even without one
    return vm;
  }
  const query = req?.query || {};
  const runsForTabs = await q('SELECT keyword FROM map_rank_runs WHERE project_id = ? ORDER BY id DESC LIMIT 60', [project.id]);
  const kwTabs = [];
  for (const r of runsForTabs) if (!kwTabs.some((k) => k.label.toLowerCase() === r.keyword.toLowerCase()) && kwTabs.length < 10) kwTabs.push({ key: r.keyword.toLowerCase().slice(0, 40), label: r.keyword });
  const tabs = [...kwTabs, ...MAP_RANK_TABS.map((t) => ({ ...t, href: `/local/map-rank?project=${project.id}&tab=${t.key}` })), gridTab];
  const rows = await q('SELECT * FROM map_rank_grids WHERE project_id = ? AND workspace_id = ? ORDER BY id', [project.id, workspace.id]);
  const grids = rows.map(gridOf);
  const isOwner = isOwnerUser(user);
  const flash = MR_GRID_FLASH[query.op] || null;
  const snap = await latestSnapshot(project.id);
  const biz = businessFor(project, {}, snap);
  const defaults = defaultGridsFor(project);
  const sovNote = 'SoV % = sum over all cells of 1/rank (not listed = 0) / number of cells x 100, the same formula as the Visibility index, so your row equals that KPI. Avg rank = mean rank over the cells where the business is listed. Our own formula; Semrush\'s Share of Voice weighting is unpublished.';
  const computed = `A grid config is a centre (lat, lon), a size (n x n), a radius (km from the centre to the outer row) and one keyword. Configs are stored, never results: each Run stores a normal grid run tagged with the grid. Defaults for ${String(project.domain)}: ${defaults.length ? defaults.map((d) => `${d.label} (${d.radiusKm} km, "${d.keyword}")`).join(', ') : 'none (type a keyword to seed Richmond 3x3 and Lexington 5x5)'}; they are added only when you click "Add default grids". ${sovNote} History compares only runs with the identical centre, size, radius and keyword; editing any of them starts a new series. Run price = points x $${MAPS_UNIT()} list price.`;
  const base = { view: 'local-map-rank', tabs, extra: { mode: 'grids', grids, sel: null, defaults, isOwner, flash, rk: newRk(), unit: MAPS_UNIT(), prices: [3, 5, 7].map((n) => ({ n, perRun: gridPrice(n), perMonth: Math.round(gridPrice(n) * WEEKS_PER_MONTH * 10000) / 10000 })) }, computed };
  if (!grids.length) {
    return { ...base, state: 'empty', message: defaults.length ? `No city grids yet. "Add default grids" stores ${defaults.length} configs (${defaults.map((d) => d.label).join(', ')}); nothing runs or spends until you press Run on a grid.` : 'No city grids yet. Add one below, or type a keyword and add the default Richmond 3x3 and Lexington 5x5 grids.', source: { name: 'RankHub database', fetchedAt: new Date(), cost: 0, cached: true } };
  }
  const sel = grids.find((x) => String(x.id) === String(query.grid)) || grids[0];
  let notice = null;
  let cost = 0; let cached = true; let ranNow = false; let pending = null; let redirect;
  // BUG-008: Run queues the grid as a background job keyed by the request (rk), then redirects to ?mr_job=, which
  // reads the job: a retry of the same Run reuses the job and never pays twice; the page polls until it is stored.
  let jobSt = null;
  if (input.run && query.action === 'run_grid' && String(query.grid) === String(sel.id)) {
    const queued = await queueGridRun({ workspaceId: workspace.id, projectId: project.id, keyword: sel.keyword, n: sel.n, radiusKm: sel.radiusKm, biz: { ...biz, lat: sel.lat, lon: sel.lon }, gridId: sel.id, gridLabel: sel.label, rk: query.rk });
    jobSt = await gridJobStatus(queued.jobId, { workspaceId: workspace.id, projectId: project.id });
    redirect = `/local/map-rank?project=${project.id}&tab=grids&grid=${sel.id}&mr_job=${queued.jobId}`;
  } else if (query.mr_job) {
    jobSt = await gridJobStatus(query.mr_job, { workspaceId: workspace.id, projectId: project.id });
    if (jobSt && jobSt.gridId != null && Number(jobSt.gridId) !== Number(sel.id)) jobSt = null;
  }
  if (jobSt) {
    if (jobSt.state === 'done' && jobSt.runId) {
      notice = `Grid run #${jobSt.runId} stored for ${sel.label} (background job #${jobSt.jobId}). ${showPrices(req.auth) ? `Actual cost $${Number(jobSt.cost || 0).toFixed(4)}` : 'Done'}${jobSt.cached ? ' (all points from cache)' : ''}.`;
      cost = Number(jobSt.cost || 0); cached = !!jobSt.cached; ranNow = true; pending = { jobId: jobSt.jobId, state: 'done', runId: jobSt.runId };
    } else if (jobSt.state === 'done' && jobSt.needs) {
      return { ...base, state: jobSt.needs.state || 'needs', message: jobSt.needs.message, extra: { ...base.extra, sel }, redirect };
    } else if (jobSt.state === 'done' || jobSt.state === 'failed') {
      notice = `Grid job #${jobSt.jobId} did not store a run: ${jobSt.error || 'unknown error'}. Reloading never charges again; press Run to try once more.`;
      pending = { jobId: jobSt.jobId, state: jobSt.state };
    } else {
      const poll = `/local/map-rank?project=${project.id}&tab=grids&grid=${sel.id}&mr_job=${jobSt.jobId}`;
      notice = `${sel.label} is queued as background job #${jobSt.jobId} (${jobSt.state}). It starts within a minute; this page updates by itself when the grid is stored. Reloading or pressing Run again for this request never pays twice.`;
      pending = { jobId: jobSt.jobId, state: jobSt.state, pollUrl: `${poll}&format=json`, doneUrl: poll };
    }
  }
  const runs = await gridRuns(project.id, sel);
  const latest = runs[0] || null;
  const sov = latest ? shareOfVoice(latest.g, biz) : null;
  const scheds = await q('SELECT id, active, next_run_at, est_cost FROM map_rank_schedules WHERE project_id = ? AND grid_id = ?', [project.id, sel.id]);
  const history = runs.map((r) => { const s = gridSummary(r.g); return { id: r.id, when: ymdhm(r.run_at), avg: s.avg, ranked: `${s.ranked}/${s.total}`, top3: s.top3, visibility: s.visibility, cost: Number(r.cost), scheduled: r.g.scheduled ? 'weekly' : 'manual' }; });
  const prev = history[1];
  const gridRows = grids.map((x) => ({ label: x.label, city: x.city, keyword: x.keyword, size: `${x.n}x${x.n} · ${x.radiusKm} km`, centre: `${x.lat}, ${x.lon}`, perRun: gridPrice(x.n), href: `/local/map-rank?project=${project.id}&tab=grids&grid=${x.id}`,
    actions: [{ label: 'Open', href: `/local/map-rank?project=${project.id}&tab=grids&grid=${x.id}` }, { label: 'Delete', href: `/x/map-rank/grids/${x.id}/delete`, method: 'post', body: { project: project.id } }] }));
  const kpis = latest ? gridKpis(latest.g).slice(0, 4) : [{ label: 'Points', value: sel.n * sel.n, sub: `${sel.n}x${sel.n}, ${sel.radiusKm} km` }, ...(showPrices(req.auth) ? [{ label: 'Price per run', value: `$${gridPrice(sel.n).toFixed(4)}`, sub: `$${MAPS_UNIT()} per call` }] : []), { label: 'Stored runs', value: 0, sub: 'press Run to make the first' }];
  if (latest && prev) kpis.push({ label: 'Change vs previous run', value: prev.visibility != null && history[0].visibility != null ? `${Math.round((history[0].visibility - prev.visibility) * 10) / 10} pts` : '—', sub: `visibility, identical grid #${prev.id} (${prev.when})` });
  return {
    ...base, state: 'ok',
    message: notice || (latest ? undefined : `${sel.label}: no run yet. Run it${priceHint(gridPrice(sel.n), req.auth, { bare: true, sep: ' for' })} (${sel.n * sel.n} Maps calls), or schedule it weekly.`),
    redirect,
    extra: { ...base.extra, pending, sel, grid: latest?.g || null, viewing: latest?.id || null, scheds, price: gridPrice(sel.n), perMonth: Math.round(gridPrice(sel.n) * WEEKS_PER_MONTH * 10000) / 10000, biz },
    kpis,
    tables: [
      ...(sov ? [{ title: `Share of voice: ${sel.label}, "${sel.keyword}" (run #${latest.id})`, columns: [{ key: 'business', label: 'Business' }, { key: 'domain', label: 'Domain' }, { key: 'avgRank', label: 'Avg rank', align: 'right' }, { key: 'sov', label: 'SoV %', align: 'right' }, { key: 'top3', label: 'Cells in top 3', align: 'right' }, { key: 'cellsListed', label: 'Cells listed', align: 'right' }, { key: 'rating', label: 'Rating', align: 'right' }, { key: 'votes', label: 'Reviews', align: 'right' }], rows: sov.rows.slice(0, 25), note: `${sovNote}${sov.depth === 'top3' ? ' This run predates full-result storage, so only the top 3 per cell are counted.' : ' Counts the top 20 per cell.'}` }] : []),
      { title: `History: identical runs of ${sel.label} only`, columns: [{ key: 'when', label: 'Run (UTC)' }, { key: 'scheduled', label: 'How' }, { key: 'ranked', label: 'Ranked cells', align: 'right' }, { key: 'avg', label: 'Avg position', align: 'right' }, { key: 'top3', label: 'Top-3 cells', align: 'right' }, { key: 'visibility', label: 'Visibility %', align: 'right' }, ...(showPrices(req.auth) ? [{ key: 'cost', label: 'Cost', align: 'right', kind: 'usd' }] : [])], rows: history, note: 'Only runs with the same centre, size, radius and keyword are compared over time; a run of a different grid or keyword never enters this series.' },
      { title: `Grids (${grids.length})`, columns: [{ key: 'label', label: 'Grid', link: 'href' }, { key: 'keyword', label: 'Keyword' }, { key: 'size', label: 'Size' }, { key: 'centre', label: 'Centre' }, ...(showPrices(req.auth) ? [{ key: 'perRun', label: 'Per run', align: 'right', kind: 'usd' }] : []), { key: 'actions', label: '', kind: 'actions' }], rows: gridRows },
    ],
    source: ranNow ? { name: 'DataForSEO Maps SERP', fetchedAt: new Date(), cost, cached } : { name: 'DataForSEO Maps SERP (stored grid runs)', fetchedAt: latest?.run_at || new Date(), cost: 0, cached: true },
  };
});

// ---------- Gap 8: review competitor comparison (tab on /local/reviews) ----------
export const RIVAL_REVIEWS_PRICE = () => PRICE_ESTIMATE['business_data/google/reviews/task_post'];
export const RIVAL_CACHE_DAYS = 7;

// Latest stored run per grid signature (grid + keyword), labelled with the grid config when it has one.
export async function latestGridRuns(projectId) {
  const runs = await q('SELECT id, keyword, grid, grid_id, run_at FROM map_rank_runs WHERE project_id = ? ORDER BY id DESC LIMIT 300', [projectId]);
  const labels = new Map((await q('SELECT id, label FROM map_rank_grids WHERE project_id = ?', [projectId])).map((r) => [r.id, r.label]));
  const seen = new Set(); const out = [];
  for (const r of runs) {
    const g = parseJson(r.grid) || {};
    const sig = runSignature(g);
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push({ runId: r.id, keyword: r.keyword, label: `${labels.get(r.grid_id) || `${g.n}x${g.n} grid`} "${r.keyword}"`, grid: g, runAt: r.run_at });
  }
  return out;
}

const reviewsBase = getTool('local/reviews');
registerTool('local/reviews', async (ctx) => {
  const { input, project, workspace, req, dfs } = ctx;
  if (!project) return reviewsBase.handler(ctx);
  const compTab = { key: 'competitors', label: 'Competitors', href: `/local/reviews?project=${project.id}&tab=competitors` };
  if (input.tab !== 'competitors') {
    const vm = await reviewsBase.handler(ctx);
    if (vm) vm.tabs = [...(vm.tabs || [{ key: 'all', label: 'All', href: `/local/reviews?project=${project.id}` }]), compTab];
    return vm;
  }
  const query = req?.query || {};
  const tabs = [{ key: 'all', label: 'All', href: `/local/reviews?project=${project.id}` }, compTab];
  const snap = await latestSnapshot(project.id);
  const biz = businessFor(project, {}, snap);
  const profile = snap?.data?.profile || null;
  const stored = await q('SELECT rating, review_time FROM reviews WHERE project_id = ?', [project.id]);
  const vOurs = velocity(stored);
  const rated = stored.filter((r) => r.rating != null);
  const ourCount = profile?.rating?.votes_count ?? null;
  const ourRating = profile?.rating?.value ?? (rated.length ? Math.round((rated.reduce((n, r) => n + Number(r.rating), 0) / rated.length) * 100) / 100 : null);
  const grids = await latestGridRuns(project.id);
  const rivals = rivalsFromGrids(grids, biz).slice(0, 20);
  const price = RIVAL_REVIEWS_PRICE();
  let notice = null; let spent = 0; let posted = false;
  if (input.run && query.action === 'rival_reviews' && query.rival) {
    const rv = rivals.find((x) => x.key === String(query.rival));
    if (!rv) notice = 'That business is not in the stored grids any more.';
    else {
      const have = await one('SELECT * FROM local_rival_reviews WHERE project_id = ? AND rival_key = ?', [project.id, rv.key]);
      const fresh = have && (have.status === 'queued' || (have.status === 'done' && Date.now() - new Date(have.fetched_at).getTime() < RIVAL_CACHE_DAYS * 86400000));
      if (fresh) notice = have.status === 'queued' ? `Reviews for ${rv.name} are already queued (job #${have.job_id}).` : `Reviews for ${rv.name} were fetched ${ymdhm(have.fetched_at)} UTC; reused for ${RIVAL_CACHE_DAYS} days, nothing spent.`;
      else {
        try {
          const p = await postTask(dfs, workspace.id, 'business_data/google/reviews', { keyword: rv.cid ? `cid:${rv.cid}` : rv.name, location_code: project.location_code, language_code: 'en', depth: 20, sort_by: 'newest' }, { kind: 'rival_reviews', projectId: project.id, keyword: rv.key, rivalKey: rv.key });
          await q('INSERT INTO local_rival_reviews (project_id, rival_key, name, cid, status, cost, job_id) VALUES (?, ?, ?, ?, "queued", ?, ?) ON DUPLICATE KEY UPDATE name = VALUES(name), cid = VALUES(cid), status = "queued", error = NULL, cost = VALUES(cost), job_id = VALUES(job_id)', [project.id, rv.key, rv.name.slice(0, 255), rv.cid, p.cost || 0, p.jobId]);
          spent = p.cost || 0; posted = true;
          notice = `Review task posted for ${rv.name} (job #${p.jobId}${priceText(req.auth, `, $${Number(spent).toFixed(4)}`)}). The queue polls it every 2 minutes; reload this tab.`;
        } catch (e) { const n = dfsNeeds(e); if (n) return { ...n, view: 'local-reviews', tabs, extra: { mode: 'competitors' } }; notice = e.message; }
      }
    }
  }
  const fetchedRows = new Map((await q('SELECT * FROM local_rival_reviews WHERE project_id = ?', [project.id])).map((r) => [r.rival_key, r]));
  const fmtVel = (v) => (v.fetched ? `${v.floor ? '≥ ' : ''}${v.last30}` : '—');
  const ourVel = fmtVel(vOurs);
  const rows = [{ business: `${biz.name || project.name} (you)`, grids: grids.length ? `${grids.length} grid(s)` : '—', bestRank: null, top3Cells: null, rating: ourRating, votes: ourCount ?? (stored.length ? `${stored.length} fetched` : null), velocity: ourVel, velSource: stored.length ? `${vOurs.fetched} stored review(s)` : 'fetch reviews on the All tab', hint: '', actions: [] }];
  for (const r of rivals) {
    const f = fetchedRows.get(r.key);
    const fresh = f && f.status === 'done' && Date.now() - new Date(f.fetched_at).getTime() < RIVAL_CACHE_DAYS * 86400000;
    const vel = f && f.status === 'done' ? `${f.fetched && f.oldest && new Date(f.oldest).getTime() >= Date.now() - 30 * 86400000 ? '≥ ' : ''}${f.last30 ?? 0}` : '—';
    rows.push({
      business: r.name, grids: r.grids.join('; '), bestRank: r.bestRank, top3Cells: r.top3Cells, rating: r.rating, votes: r.votes, velocity: vel,
      velSource: f ? (f.status === 'done' ? `${f.fetched} newest reviews, fetched ${ymdhm(f.fetched_at).slice(0, 10)}` : f.status === 'failed' ? `failed: ${f.error || ''}` : `queued (job #${f.job_id})`) : 'not fetched',
      hint: reviewHint(r, ourCount ?? stored.length),
      actions: fresh || f?.status === 'queued' ? [] : [{ label: `Fetch recent reviews${priceHint(price, req.auth)}`, href: `/local/reviews?project=${project.id}&tab=competitors&run=1&action=rival_reviews&rival=${encodeURIComponent(r.key)}` }],
    });
  }
  const hinted = rows.filter((r) => r.hint).length;
  return {
    view: 'local-reviews', tabs, state: rivals.length ? 'ok' : 'empty',
    message: notice || (rivals.length ? undefined : 'No map-pack rivals stored yet. Run a Map Rank grid first; the rivals, their rating and review count come from those Maps results at no extra cost.'),
    kpis: [
      { label: 'Our reviews on Google', value: ourCount ?? '—', sub: profile ? `GBP snapshot ${ymdhm(snap.fetchedAt).slice(0, 10)}` : 'fetch the profile on GBP Optimization' },
      { label: 'Our rating', value: ourRating ?? '—', sub: profile?.rating?.value != null ? 'from the GBP snapshot' : rated.length ? `mean of ${rated.length} fetched` : '' },
      { label: 'Our reviews / 30 days', value: ourVel, sub: vOurs.floor ? 'every fetched review is newer than 30 days: fetch more for the full count' : `${vOurs.fetched} stored review(s)` },
      { label: 'Rivals in our grids', value: rivals.length, sub: hinted ? `${hinted} with 2x our reviews and a top-3 spot` : `from ${grids.length} stored grid(s)` },
    ],
    tables: [{ title: 'Reviews: us vs map-pack rivals', columns: [{ key: 'business', label: 'Business' }, { key: 'grids', label: 'Seen in' }, { key: 'bestRank', label: 'Best rank', align: 'right' }, { key: 'top3Cells', label: 'Top-3 cells', align: 'right' }, { key: 'rating', label: 'Rating', align: 'right' }, { key: 'votes', label: 'Reviews', align: 'right' }, { key: 'velocity', label: 'Reviews / 30 days', align: 'right' }, { key: 'velSource', label: 'Velocity source' }, { key: 'hint', label: 'Decision hint' }, { key: 'actions', label: '', kind: 'actions' }], rows, note: 'Rating and review count of rivals come from the latest stored Maps grid rows' + priceText(req.auth, ' ($0)') + '.' }],
    extra: { mode: 'competitors', price, cacheDays: RIVAL_CACHE_DAYS },
    source: posted ? { name: 'DataForSEO Business Data reviews (task queue) · stored Maps grids', fetchedAt: new Date(), cost: spent, cached: false } : { name: 'RankHub database (stored Maps grids, reviews, rival review counts)', fetchedAt: new Date(), cost: 0, cached: true },
    computed: `Rivals = every business listed in the latest stored run of each Map Rank grid and keyword (top 20 per cell; top 3 for runs stored before 10/01), excluding us (matched by CID, domain or name). Rating and review count are the Maps SERP values of that run. Reviews / 30 days = reviews with a date in the last 30 days among the newest reviews fetched; "≥" means every fetched review is newer than 30 days, so the real count may be higher. A rival's velocity needs one priced Run: business_data/google/reviews task_post, 20 newest reviews, $${price} list price per rival, reused for ${RIVAL_CACHE_DAYS} days. Decision hint: a rival with a top-3 cell and at least 2x our Google review count reads "Ask for a GoHighLevel review campaign" (text only; GoHighLevel sends review requests, RankHub never does).`,
  };
});
