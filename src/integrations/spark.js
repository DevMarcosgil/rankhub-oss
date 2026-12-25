// Spark API client (https://sparkapi.com/v1), the FlexMLS data API behind contacts, saved searches, listing carts,
// rosters, portals, quick-search templates and listing history. Auth: a Spark "bearer token API key"
// (Authorization: Bearer <access token>) plus the X-SparkApi-User-Agent header. Marcos has no Spark key yet (the
// FlexMLS MCP token answers 401 here), so every function returns SPARK_KEY_MISSING until one is saved in
// Settings > Connections > Spark (or SPARK_ACCESS_TOKEN for the internal workspace).
// Endpoint paths are the ones in https://sparkplatform.com/docs/api_services (checked 2026-10-10). /messages and
// /notifications are NOT in today's service list (their doc pages answer 404); they are kept as legacy calls and
// surface Spark's own answer.
// Responses keep Spark's envelope: { D: { Success, Results, Pagination } }. We return { results, pagination }.

export const SPARK_BASE = 'https://sparkapi.com/v1';
export const SPARK_UA = 'RankHub-Realty/1.0';
export const SPARK_KEY_MISSING = Object.freeze({ error: 'spark_key_missing', message: 'No Spark API key for this project.', how_to: 'FlexMLS menu > My Spark Apps; then Settings > Connections > Spark' });
const TIMEOUT_MS = 30000;

let fetchImpl = (...a) => globalThis.fetch(...a);
/** Test seam: swap fetch (null restores the global one). */
export function setSparkFetch(fn) { fetchImpl = fn || ((...a) => globalThis.fetch(...a)); }

const clean = (o = {}) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== ''));

/** One Spark request. Returns { results, pagination } or { error, status, message }. Never throws, never echoes the token. */
export async function sparkRequest(token, path, { query = {}, method = 'GET' } = {}) {
  const t = String(token || '').trim().replace(/^Bearer\s+/i, '');
  if (!t) return { ...SPARK_KEY_MISSING };
  const qs = new URLSearchParams(clean(query)).toString();
  const url = `${SPARK_BASE}${path}${qs ? `?${qs}` : ''}`;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetchImpl(url, { method, headers: { Authorization: `Bearer ${t}`, 'X-SparkApi-User-Agent': SPARK_UA, Accept: 'application/json' }, signal: ctl.signal });
    let body = null;
    try { body = await r.json(); } catch { body = null; }
    const d = body?.D || {};
    if (r.status === 401 || r.status === 403) return { error: 'spark_unauthorized', status: r.status, message: d.Message || 'Spark rejected the key (expired, revoked or not allowed for this endpoint).', how_to: SPARK_KEY_MISSING.how_to };
    if (r.status === 404) return { error: 'spark_endpoint_unavailable', status: 404, message: d.Message || `Spark has no ${path} for this key.` };
    if (!r.ok || d.Success === false) return { error: 'spark_failed', status: r.status, code: d.Code, message: d.Message || `Spark answered ${r.status}.` };
    return { results: d.Results || [], pagination: d.Pagination || null };
  } catch (e) {
    return { error: e?.name === 'AbortError' ? 'spark_timeout' : 'spark_failed', message: String(e?.message || e).slice(0, 300) };
  } finally {
    clearTimeout(timer);
  }
}

const page = (o = {}) => ({ _limit: Math.min(25, Math.max(1, Number(o.limit) || 25)), _page: Math.max(1, Number(o.page) || 1), _pagination: 1 });
const enc = encodeURIComponent;

// Contacts (Spark: /contacts, /contacts/<Id>), saved searches (/savedsearches, /contacts/savedsearches)
export const contacts = (token, o = {}) => sparkRequest(token, o.id ? `/contacts/${enc(o.id)}` : '/contacts', { query: { ...page(o), _filter: o.filter, _select: o.select } });
export const savedSearches = (token, o = {}) => sparkRequest(token, o.contactId ? `/contacts/${enc(o.contactId)}/savedsearches` : o.allContacts ? '/contacts/savedsearches' : '/savedsearches', { query: page(o) });
// Listing collections = listing carts (/listingcarts)
export const listingCarts = (token, o = {}) => sparkRequest(token, o.id ? `/listingcarts/${enc(o.id)}` : '/listingcarts', { query: page(o) });
// Legacy (not in today's service list; Spark's 404 comes back as spark_endpoint_unavailable)
export const messages = (token, o = {}) => sparkRequest(token, '/messages', { query: page(o) });
export const notifications = (token, o = {}) => sparkRequest(token, '/notifications', { query: page(o) });
// Roster: /accounts/roster (MLS roster), /accounts/by/office/<Id> (one office), /my/account (me)
export const accounts = (token, o = {}) => sparkRequest(token, o.me ? '/my/account' : o.officeId ? `/accounts/by/office/${enc(o.officeId)}` : '/accounts/roster', { query: o.me ? {} : { ...page(o), _filter: o.filter } });
export const portal = (token) => sparkRequest(token, '/portal');
export const quickSearches = (token, o = {}) => sparkRequest(token, o.id ? `/searchtemplates/quicksearches/${enc(o.id)}` : '/searchtemplates/quicksearches');
export const listingHistory = (token, listingKey) => sparkRequest(token, `/listings/${enc(listingKey)}/history`);
export const listings = (token, o = {}) => sparkRequest(token, '/listings', { query: { ...page(o), _filter: o.filter, _select: o.select, _orderby: o.orderby } });

/** Hot sheet over Spark: listings modified in the last N days, optional extra filter. */
export function hotSheet(token, { days = 1, filter, limit, page: p } = {}) {
  const n = Math.min(30, Math.max(1, Number(days) || 1));
  const f = [`ModificationTimestamp Ge days(-${n})`, filter].filter(Boolean).join(' And ');
  return listings(token, { filter: f, select: 'ListingId,ListingKey,UnparsedAddress,ListPrice,MlsStatus,ModificationTimestamp,StatusChangeTimestamp', orderby: '-ModificationTimestamp', limit, page: p });
}

/**
 * Reverse prospecting over Spark: which saved searches (with their contact) match one listing. Spark has no
 * listing -> searches endpoint and a SavedSearch filter cannot be combined with other fields, so each saved search
 * is run (ListingId only) and checked for the listing. Capped: maxSearches searches x maxPages pages of 25.
 */
export async function reverseProspect(token, { listingId, maxSearches = 25, maxPages = 4 } = {}) {
  if (!String(token || '').trim()) return { ...SPARK_KEY_MISSING };
  if (!listingId) return { error: 'bad_request', message: 'Send mls_number.' };
  const ss = await savedSearches(token, { allContacts: true, limit: 25 });
  if (ss.error) return ss;
  const searches = (ss.results || []).slice(0, maxSearches);
  const matches = [];
  let truncated = (ss.results || []).length > maxSearches;
  for (const s of searches) {
    for (let p = 1; p <= maxPages; p++) {
      const r = await listings(token, { filter: `SavedSearch Eq '${String(s.Id).replace(/'/g, '')}'`, select: 'ListingId', limit: 25, page: p });
      if (r.error) return r;
      if ((r.results || []).some((l) => String(l.StandardFields?.ListingId) === String(listingId))) { matches.push({ saved_search_id: s.Id, name: s.Name, contact_ids: s.ContactIds || [] }); break; }
      const pages = r.pagination?.TotalPages || 1;
      if (p >= pages) break;
      if (p === maxPages) truncated = true;
    }
  }
  return { listing_id: String(listingId), searches_checked: searches.length, matches, truncated };
}
