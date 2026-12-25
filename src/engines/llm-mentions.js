// DataForSEO LLM Mentions (ai_optimization/llm_mentions/search_mentions/live): the request we send and a parser hardened
// against the vendor's documented response (docs.dataforseo.com/v3/ai_optimization/llm_mentions/search_mentions/live, read
// 2026-10-17; fixture test/fixtures/dfs/llm-mentions-search.doc.json is the first item of that page's own example, with the
// unescaped quotes of the published sample fixed). Not run live from this build.
//
// Documented facts this relies on:
//   request   target[] (up to 10 entities; at least one domain or keyword entity with search_filter "include"),
//             location_code (default 2840), language_code (default "en"), platform "google" (Google AI Overview) or "chat_gpt",
//             limit (default 100, max 1000), offset, filters, order_by. ChatGPT data is United States + English only.
//   response  result[0] { total_count, offset, search_after_token, items_count, items[] }; each item { platform, model_name
//             ("google_ai_overview" for Google), location_code, language_code, question, answer (markdown), sources[] { snippet,
//             source_name, rank, title, domain, url, publication_date }, search_results (chat_gpt only, may be null), ai_search_volume,
//             monthly_searches[] { year, month, search_volume }, first_response_at, last_response_at, brand_entities (chat_gpt only),
//             fan_out_queries (chat_gpt only), is_web_search_based }.
// Price (dataforseo.com/pricing/ai-optimization/llm-mentions, read 2026-10-17): $0.10 per task + $0.001 per row returned.
import { domainMatches, normalizeDomain } from './ranktrack.js';

export const MENTIONS_TASK_USD = 0.1;
export const MENTIONS_ROW_USD = 0.001;
export const MENTION_PLATFORMS = { google: 'Google AI Overview', chat_gpt: 'ChatGPT', both: 'Both platforms' };

export function mentionsPrice(limit = 20) {
  const n = Math.max(1, Math.min(1000, Math.round(Number(limit) || 20)));
  return Math.round((MENTIONS_TASK_USD + MENTIONS_ROW_USD * n) * 1000) / 1000;
}

// platform: 'google' | 'chat_gpt' | 'both' (omitted from the request, which returns both). ChatGPT data exists for the US in
// English only, so any other location is sent as the United States by the caller (country-level lists, see aiLocation).
export function mentionsTask(domain, { platform = 'google', limit = 20, locationCode = 2840 } = {}) {
  const d = normalizeDomain(domain);
  if (!d) throw new Error('A project domain is required.');
  const task = { target: [{ domain: d, search_filter: 'include' }], location_code: Number(locationCode) || 2840, language_code: 'en', limit: Math.max(1, Math.min(1000, Math.round(Number(limit) || 20))) };
  if (platform === 'google' || platform === 'chat_gpt') task.platform = platform;
  if (platform === 'chat_gpt') task.location_code = 2840;
  return task;
}

const arr = (v) => (Array.isArray(v) ? v : []);
const host = (s) => { if (!s) return null; try { return new URL(s).hostname.replace(/^www\./, '').toLowerCase(); } catch { return null; } };

export function parseMentions(result, projectDomain) {
  const r = Array.isArray(result) ? result[0] : result;
  const items = arr(r?.items).map((it) => {
    const sources = arr(it.sources).map((s) => ({ domain: s?.domain ? normalizeDomain(s.domain) : host(s?.url), url: s?.url || null, title: s?.title || s?.source_name || null, rank: s?.rank ?? null })).filter((s) => s.domain || s.url);
    const ours = sources.some((s) => domainMatches(s.domain, projectDomain));
    const monthly = arr(it.monthly_searches).filter((m) => m && m.year && m.month).map((m) => ({ year: Number(m.year), month: Number(m.month), volume: m.search_volume ?? null }));
    return {
      platform: it.platform || null,
      model: it.model_name || null,
      question: String(it.question || ''),
      answer: String(it.answer || ''),
      sources,
      ourSource: ours,
      volume: it.ai_search_volume ?? null,
      monthly,
      firstSeen: it.first_response_at || null,
      lastSeen: it.last_response_at || null,
      webSearch: typeof it.is_web_search_based === 'boolean' ? it.is_web_search_based : null,
      brands: arr(it.brand_entities).map((b) => b?.title).filter(Boolean),
      fanOut: arr(it.fan_out_queries).filter(Boolean),
      searchedDomains: [...new Set(arr(it.search_results).map((s) => (s?.domain ? normalizeDomain(s.domain) : host(s?.url))).filter(Boolean))],
    };
  });
  // The page's example uses `offset`; older text said `current_offset`. Read either.
  return { total: r?.total_count ?? items.length, offset: r?.offset ?? r?.current_offset ?? 0, itemsCount: r?.items_count ?? items.length, items, nextToken: r?.search_after_token || null, ourSourceCount: items.filter((i) => i.ourSource).length };
}

// What the page prints per row (kept short; the full answer stays in the cache).
export function mentionRow(it) {
  return { platform: it.platform || 'google', question: it.question, answer: it.answer.slice(0, 240), sources: it.sources.map((x) => x.domain || x.url).filter(Boolean).slice(0, 4).join(', '), volume: it.volume, ours: it.ourSource ? 'cited' : '', lastSeen: it.lastSeen };
}
