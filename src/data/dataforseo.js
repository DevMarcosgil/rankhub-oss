// DataForSEO v3 adapter: Basic auth, cache, atomic budgets and usage provenance.
// Every POST body is an ARRAY of task objects. Cost is read from the response and
// logged per workspace; the plan cap is checked before any un-cached call.
import crypto from 'node:crypto';
import { config } from '../config.js';
import { q, one } from '../db.js';
import { reserveSpend, settleSpend, markSpendUncertain, recordCachedUsage } from '../budgets.js';
import { currentContext } from '../context.js';
import { showPrices } from '../simple/prices.js';
import { resolveGotoItems } from './goto-links.js';

const LIVE = 'https://api.dataforseo.com/v3/';
const SANDBOX = 'https://sandbox.dataforseo.com/v3/';

export class DataForSeoError extends Error {
  constructor(message, extra = {}) {
    super(message);
    Object.assign(this, extra);
  }
}

export function isConfigured() {
  return !!(config.dataforseo.login && config.dataforseo.password);
}

function authHeader() {
  return 'Basic ' + Buffer.from(`${config.dataforseo.login}:${config.dataforseo.password}`).toString('base64');
}

export function cacheKey(endpoint, task) {
  const sorted = (value) => Array.isArray(value) ? value.map(sorted) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value;
  const canon = JSON.stringify(sorted(task));
  return crypto.createHash('sha256').update(`${endpoint}\n${canon}`).digest('hex');
}

// Existing estimated prices per call reserve budget before HTTP. Provider invoices
// remain authoritative; review these estimates before publishing plan allowances.
export const PRICE_ESTIMATE = {
  'dataforseo_labs/google/keywords_for_site/live': 0.02,
  'dataforseo_labs/google/domain_rank_overview/live': 0.02,
  'dataforseo_labs/google/ranked_keywords/live': 0.02,
  'dataforseo_labs/google/competitors_domain/live': 0.02,
  'dataforseo_labs/google/domain_intersection/live': 0.02,
  'dataforseo_labs/google/relevant_pages/live': 0.02,
  'dataforseo_labs/google/keyword_overview/live': 0.02,
  'dataforseo_labs/google/keyword_ideas/live': 0.02,
  'dataforseo_labs/google/keyword_suggestions/live': 0.02,
  'dataforseo_labs/google/related_keywords/live': 0.02,
  'dataforseo_labs/google/bulk_keyword_difficulty/live': 0.02,
  'dataforseo_labs/google/search_intent/live': 0.005,
  'dataforseo_labs/google/historical_rank_overview/live': 0.02,
  'dataforseo_labs/google/bulk_traffic_estimation/live': 0.02,
  'dataforseo_labs/google/subdomains/live': 0.02,
  'dataforseo_labs/google/categories_for_domain/live': 0.02,
  'backlinks/summary/live': 0.02,
  'backlinks/backlinks/live': 0.03,
  'backlinks/referring_domains/live': 0.03,
  'backlinks/referring_networks/live': 0.02,
  'backlinks/anchors/live': 0.03,
  'backlinks/domain_pages_summary/live': 0.03,
  'backlinks/competitors/live': 0.03,
  'backlinks/domain_intersection/live': 0.03,
  'backlinks/bulk_ranks/live': 0.02,
  // Lane S3 (2026-10-17). Reservation estimates sized for the page sizes the pages request; the settled charge is the provider's.
  'backlinks/history/live': 0.03, // list price $0.024/task + $0.000036/row, ~90 monthly rows
  'dataforseo_labs/google/page_intersection/live': 0.03, // $0.012/task + $0.00012/item, 100 items
  'content_analysis/search/live': 0.03, // $0.024/task + $0.000036/row (dataforseo.com/pricing/content-analysis, read 2026-10-17), 100 rows
  'content_analysis/summary/live': 0.03,
  'serp/google/organic/live/regular': 0.002,
  'serp/google/organic/live/advanced': 0.003,
  'serp/google/maps/live/advanced': 0.003,
  'serp/google/news/live/advanced': 0.003,
  'business_data/google/my_business_info/live': 0.003,
  'business_data/google/reviews/task_post': 0.01,
  'business_data/google/my_business_updates/task_post': 0.01,
  'business_data/google/questions_and_answers/live': 0.01,
  'business_data/business_listings/search/live': 0.01, // GBP Optimizer resolver (Place ID lookup); estimate, provider invoice authoritative
  'merchant/google/products/task_post': 0.003,
  'keywords_data/google_ads/search_volume/live': 0.09, // live mode, one task per request, up to 1,000 keywords per task at one price; measured $0.09 on 2026-10-02
  'keywords_data/google_ads/keywords_for_site/live': 0.05,
  'keywords_data/google_trends/explore/live': 0.01,
  'on_page/instant_pages': 0.002,
  'ai_optimization/chat_gpt/llm_responses/live': 0.02,
  'ai_optimization/claude/llm_responses/live': 0.02,
  'ai_optimization/gemini/llm_responses/live': 0.02,
  'ai_optimization/perplexity/llm_responses/live': 0.02,
  'ai_optimization/ai_keyword_data/keywords_search_volume/live': 0.01,
  // Lane S2 (2026-10-17). Vendor pages read that day: Bing organic SERP live $0.002 per 10 results
  // (dataforseo.com/pricing/serp/bing-organic-serp-api); Google AI Mode live $0.004 per task and ChatGPT LLM Scraper live
  // $0.004 per result (…/google-serp/google-ai-mode-serp-api, …/ai-optimization/llm-scraper); LLM Mentions $0.10 per
  // task + $0.001 per row (…/ai-optimization/llm-mentions), reserved here for the 20 rows the page asks for.
  'serp/bing/organic/live/advanced': 0.002,
  'serp/google/ai_mode/live/advanced': 0.004,
  'ai_optimization/chat_gpt/llm_scraper/live/advanced': 0.004,
  'ai_optimization/llm_mentions/search_mentions/live': 0.12,
};

async function httpPost(endpoint, tasks, { sandbox, timeoutMs = 60000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    // Paid POST requests are deliberately not retried: even an HTTP 500 or timeout
    // can follow a completed, chargeable request at the provider.
    const response = await fetch((sandbox ? SANDBOX : LIVE) + endpoint.replace(/^\/+/, ''), {
      method: 'POST',
      headers: { Authorization: authHeader(), 'Content-Type': 'application/json' },
      body: JSON.stringify(tasks), signal: ctrl.signal,
    });
    const raw = await response.json();
    if (!response.ok) throw new DataForSeoError(`DataForSEO HTTP ${response.status}`, { code: 'provider_error' });
    return raw;
  } finally { clearTimeout(timer); }
}
/**
 * call(endpoint, task, opts)
 *  endpoint: 'dataforseo_labs/google/keywords_for_site/live' (no leading v3/)
 *  task: ONE task object (we wrap it in an array)
 *  opts: { workspaceId, ttlDays=7, force=false, cacheOnly=false, sandbox, http, idempotencyKey }
 * Returns { result, cost, cached, fetchedAt, task, raw }
 */
export async function call(endpoint, task, opts = {}) {
  const scope = currentContext();
  const { ttlDays = 7, force = false, http = httpPost } = opts;
  const workspaceId = scope.workspaceId || opts.workspaceId || null;
  const cacheOnly = !!opts.cacheOnly || scope.allowPaid === false || (config.isProd() && scope.allowPaid !== true);
  const sandbox = opts.sandbox ?? config.dataforseo.sandbox;
  const key = cacheKey(endpoint + (sandbox ? '#sandbox' : ''), task);

  if (!force || cacheOnly) {
    const hit = await one('SELECT response, cost_usd, fetched_at, ttl_days FROM api_cache WHERE cache_key = ?', [key]);
    if (hit) {
      const ageDays = (Date.now() - new Date(hit.fetched_at).getTime()) / 86400000;
      if (ageDays <= hit.ttl_days || cacheOnly) {
        const raw = JSON.parse(hit.response);
        const sourceCost = Number(raw.cost ?? raw.tasks?.[0]?.cost ?? hit.cost_usd);
        await recordCachedUsage({ workspaceId, provider: 'dataforseo', endpoint, sourceCostUsd: sourceCost, sourceFetchedAt: hit.fetched_at, cacheKey: key });
        return { result: extractResult(raw), cost: 0, sourceCost, cached: true, stale: ageDays > hit.ttl_days, fetchedAt: new Date(hit.fetched_at), task, raw };
      }
    }
  }
  // D-402 + SaaS rule: a page opened without Run, a public report, or a caller without an authorized POST
  // reads the cache only. A miss is reported with its price, never bought. One code for both: 'needs_run'.
  if (cacheOnly) {
    const est = PRICE_ESTIMATE[endpoint] ?? 0.05;
    const what = endpoint.split('/').slice(0, -1).join('/') || endpoint;
    // Prices are shown only to Advanced mode and owners; API and MCP callers always see them (see app.js priceAuth).
    const priceNote = showPrices(currentContext().priceAuth) ? ` (about $${est.toFixed(3)} for ${what})` : '';
    const msg = opts.cacheOnly
      ? `Not fetched yet. Press Run to fetch it${priceNote}; opening a page never spends.`
      : `Not fetched yet. A workspace member with run access must press Run to fetch it${priceNote}; this view never spends.`;
    throw new DataForSeoError(msg, { code: 'needs_run', endpoint, estimate: est });
  }
  if (!isConfigured()) throw new DataForSeoError('DataForSEO credentials are not configured (DATAFORSEO_LOGIN / DATAFORSEO_PASSWORD).', { code: 'needs_credentials' });

  const estimate = (PRICE_ESTIMATE[endpoint] ?? 0.05) * Math.max(1, Array.isArray(task.keywords) ? task.keywords.length : 1);
  const reservation = await reserveSpend({ workspaceId, provider: 'dataforseo', endpoint, estimateUsd: sandbox ? 0 : estimate, idempotencyKey: opts.idempotencyKey, dedupeKey: key });
  let raw;
  try {
    raw = await http(endpoint, [task], { sandbox });
    const actual = raw.cost ?? raw.tasks?.[0]?.cost;
    if (actual == null) throw new DataForSeoError('Provider response did not include its charge; reconciliation is required.', { code: 'unknown_cost' });
    await settleSpend(reservation.id, { actualUsd: sandbox ? 0 : actual, sourceCostUsd: actual });
  } catch (error) {
    await markSpendUncertain(reservation.id);
    error.reservationId = reservation.id;
    throw error;
  }
  if (raw.status_code !== 20000) throw new DataForSeoError(`DataForSEO API ${raw.status_code}: ${raw.status_message}`, { code: raw.status_code });
  const t = raw.tasks?.[0];
  if (!t) throw new DataForSeoError('DataForSEO returned no task');
  const cost = sandbox ? 0 : Number(raw.cost ?? t.cost ?? 0);
  const fetchedAt = new Date();
  // 20100 = Task Created: the answer to every task_post (reviews, my_business_updates, Q&A, merchant). It is a success;
  // the id in raw.tasks[0].id is what task_get needs. (Treating it as an error made every queue-only lane throw live.)
  if (t.status_code !== 20000 && t.status_code !== 20100) {
    // 40102 (no results) is a real answer; cache it briefly so we do not re-pay. Other errors are not cached.
    if (t.status_code === 40102) {
      await q('REPLACE INTO api_cache (cache_key, endpoint, params, response, cost_usd, fetched_at, ttl_days) VALUES (?, ?, ?, ?, ?, ?, ?)', [key, endpoint, JSON.stringify(task), JSON.stringify(raw), cost, fetchedAt, Math.min(ttlDays, 1)]);
      return { result: [], cost, cached: false, fetchedAt, task, raw, noResults: true };
    }
    throw new DataForSeoError(`DataForSEO task ${t.status_code}: ${t.status_message}`, { code: t.status_code, cost });
  }
  await q('REPLACE INTO api_cache (cache_key, endpoint, params, response, cost_usd, fetched_at, ttl_days) VALUES (?, ?, ?, ?, ?, ?, ?)', [key, endpoint, JSON.stringify(task), JSON.stringify(raw), cost, fetchedAt, ttlDays]);
  return { result: extractResult(raw), cost, cached: false, fetchedAt, task, raw };
}

export function extractResult(raw) {
  const t = raw?.tasks?.[0];
  const result = t?.result ?? [];
  if (Array.isArray(result)) for (const r of result) if (r && Array.isArray(r.items)) resolveGotoItems(r.items);
  return result;
}

// Google goto rollout (D-471, D-473): wrapped organic and local-pack items get their real site (breadcrumb, then
// website_name), a site-root url marked url_exact false, and the goto link kept as goto_url. See ./goto-links.js;
// the async resolver there turns a goto link into the exact page where one request pays for itself.
export { isGotoUrl, breadcrumbHost, websiteNameHost, resolveGotoItem, resolveGotoItems, resolveGotoUrl, resolveGotoUrlsFor, gotoParam, clearGotoCache, SITE_NAMES } from './goto-links.js';

// Convenience: first result object's items (most Labs/Backlinks endpoints).
export function items(res) {
  const r = res?.result?.[0];
  if (!r) return [];
  return r.items || [];
}

export async function balance() {
  const raw = await fetch(LIVE + 'appendix/user_data', { headers: { Authorization: authHeader() } }).then((r) => r.json());
  const m = raw?.tasks?.[0]?.result?.[0]?.money;
  return { balance: m?.balance ?? null, total: m?.total ?? null };
}

// Free reference lists (lane S2): DataForSEO's locations lists are GET endpoints that its pages state are not charged
// ("Your account will not be charged for using this API", docs.dataforseo.com/v3/serp/google/locations, read 2026-10-17).
// Only the allow-listed paths below can use this; any response that reports a cost above zero is refused and logged by
// the caller, so a vendor change to paid can never spend silently. No budget reservation: there is nothing to reserve.
export const FREE_GET_PATHS = /^(serp\/(google|bing)\/locations(\/[a-z]{2})?|ai_optimization\/llm_mentions\/locations_and_languages)$/;
export async function getFree(path, { http } = {}) {
  const clean = String(path || '').replace(/^\/+|\/+$/g, '');
  if (!FREE_GET_PATHS.test(clean)) throw new DataForSeoError(`${clean || '(empty)'} is not an allow-listed free endpoint.`, { code: 'not_free' });
  if (!http && !isConfigured()) throw new DataForSeoError('DataForSEO credentials are not configured (DATAFORSEO_LOGIN / DATAFORSEO_PASSWORD).', { code: 'needs_credentials' });
  const raw = http ? await http(clean) : await (async () => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 120000);
    try {
      const response = await fetch(LIVE + clean, { headers: { Authorization: authHeader() }, signal: ctrl.signal });
      if (!response.ok) throw new DataForSeoError(`DataForSEO HTTP ${response.status}`, { code: 'provider_error' });
      return await response.json();
    } finally { clearTimeout(timer); }
  })();
  const cost = Number(raw?.cost ?? raw?.tasks?.[0]?.cost ?? 0);
  if (cost > 0) throw new DataForSeoError(`${clean} reported a charge of $${cost}; refusing to treat it as free.`, { code: 'not_free', cost });
  if (raw?.status_code !== 20000) throw new DataForSeoError(`DataForSEO API ${raw?.status_code}: ${raw?.status_message}`, { code: raw?.status_code });
  return { result: extractResult(raw), cost: 0, fetchedAt: new Date(), raw };
}

// cacheOnly: serve api_cache hits (stale ones too), throw code 'needs_run' on a miss (page loads without Run, D-402;
// API calls without "run": true). onBlocked(err) sees every refused paid call (the API lists them in spend.blocked).
export function makeClient({ workspaceId, workspace, plan, cacheOnly = false, onBlocked = null } = {}) {
  return {
    cacheOnly,
    call: async (endpoint, task, opts = {}) => {
      try {
        return await call(endpoint, task, { ...opts, workspaceId, workspace, plan, cacheOnly: cacheOnly || !!opts.cacheOnly });
      } catch (e) {
        if (e.code === 'needs_run' && onBlocked) onBlocked(e);
        throw e;
      }
    },
    items,
    isConfigured,
  };
}
