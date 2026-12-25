// Row paging for the paid DataForSEO list calls (SEO parity spec row 12, lane S3).
//
// Every list pull used to be one call of 100-200 rows with no way past it. A page here is a SEPARATE paid call
// (the same endpoint with `offset`), so it follows the usual rules: a GET only reads the 7-day cache ($0), a page
// that is not cached shows its quote and is bought only by an explicit Run (POST). A page that is cached re-reads
// free. Page 1 sends NO offset key, so its cache key is the one every existing page, test and job already uses.
//
// Prices below are list prices from the vendor pages, read 2026-10-17. They are used for the quote shown on the
// Run button and for the dry-run line; the charge settled in the ledger is always DataForSEO's reported cost.
import { priceHint } from '../simple/prices.js';

export const PRICE = {
  // https://dataforseo.com/pricing/backlinks/backlinks : $0.024 per task + $0.000036 per row
  backlinks: { perTask: 0.024, perRow: 0.000036, url: 'https://dataforseo.com/pricing/backlinks/backlinks' },
  // https://dataforseo.com/pricing/dataforseo-labs/dataforseo-google-api : $0.012 per task + $0.00012 per item
  labs: { perTask: 0.012, perRow: 0.00012, url: 'https://dataforseo.com/pricing/dataforseo-labs/dataforseo-google-api' },
  // https://dataforseo.com/pricing/content-analysis : one price for every /content_analysis/* endpoint,
  // $0.024 per task + $0.000036 per row (the page's own example: 1,000 rows = $0.06).
  content: { perTask: 0.024, perRow: 0.000036, url: 'https://dataforseo.com/pricing/content-analysis' },
};

// Offset ceiling. DataForSEO documents 20,000 for backlinks/backlinks and recommends offset only up to 10,000 for
// content_analysis; it states no ceiling for Labs or for referring_domains. One conservative ceiling for all of them.
export const MAX_OFFSET = 10000;

export function priceLane(endpoint) {
  const e = String(endpoint || '');
  if (e.startsWith('backlinks/')) return 'backlinks';
  if (e.startsWith('dataforseo_labs/')) return 'labs';
  if (e.startsWith('content_analysis/')) return 'content';
  return null;
}

// What one page of `rows` rows costs on `endpoint` (list price); null when the endpoint has no price table here.
export function quoteUsd(endpoint, rows) {
  const p = PRICE[priceLane(endpoint)];
  if (!p) return null;
  return Math.round((p.perTask + p.perRow * Math.max(0, Number(rows) || 0)) * 100000) / 100000;
}

// ?page=N (1-based). Anything that is not a whole number of at least 1 is page 1.
export function pageOf(query) {
  const n = Number.parseInt(query?.page, 10);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, 100000) : 1;
}

export function lastPageAllowed(size) {
  return Math.floor(MAX_OFFSET / Math.max(1, size)) + 1;
}

// The task for page `page`. Page 1 is returned untouched (no offset key) so its cache key does not change.
export function pagedTask(task, page, size) {
  if (!(page > 1)) return task;
  return { ...task, offset: Math.min(MAX_OFFSET, (page - 1) * size) };
}

// URL of a page of the same tool view: keeps the current filters, drops one-shot params, `run=1` only when asked
// (the link is then used as a POST form action).
export function pageHref(basePath, query, page, { run = false } = {}) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query || {})) {
    if (['page', 'run', 'format', 'action', 'table'].includes(k) || v == null || typeof v === 'object') continue;
    qs.set(k, String(v));
  }
  if (page > 1) qs.set('page', String(page));
  if (run) qs.set('run', '1');
  const s = qs.toString();
  return s ? `${basePath}?${s}` : basePath;
}

// The pager block a table carries (t.pager), drawn by views/partials/tables.ejs.
//   shown     rows on this page         total   index total_count (null = unknown)
//   nextCached  is the next page already in the cache (free to open)
// The next page is offered only while the index has rows beyond this page and the offset ceiling allows it.
export function buildPager({ basePath, query, page, size, shown, total, endpoint, nextCached = false, auth = null, nextRows = size }) {
  const from = shown ? (page - 1) * size + 1 : 0;
  const to = shown ? (page - 1) * size + shown : 0;
  const pages = total != null ? Math.max(1, Math.ceil(total / size)) : null;
  const more = total != null ? to < total : shown >= size;
  const allowed = page < lastPageAllowed(size);
  const quote = quoteUsd(endpoint, nextRows);
  const next = more && allowed
    ? { page: page + 1, cached: !!nextCached, href: pageHref(basePath, query, page + 1, { run: !nextCached }), quote, label: nextCached ? `Next page (${page + 1}, cached, free)` : `Fetch page ${page + 1}${priceHint(quote, auth, { bare: true, sep: ', ' })}` }
    : null;
  const prev = page > 1 ? { page: page - 1, href: pageHref(basePath, query, page - 1) } : null;
  const capped = more && !allowed ? `Paging stops at row ${MAX_OFFSET.toLocaleString('en-US')}; narrow the filters to see the rest.` : null;
  return { page, size, from, to, total, pages, prev, next, capped };
}
