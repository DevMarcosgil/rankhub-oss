// Content discovery and web brand mentions (spec row 13): task builders and row shaping over DataForSEO's
// Content Analysis API (content_analysis/search/live). Field names come from the doc mirror
// (reference/dataforseo/pages/v3__content_analysis__search__live). Pure functions: nothing here calls the network.
//
// Price: one rate for every /content_analysis/* endpoint, $0.024 per task + $0.000036 per row
// (https://dataforseo.com/pricing/content-analysis, read 2026-10-17; the page's own example is 1,000 rows = $0.06).
// That is list price; the charge settled in the ledger is whatever the response reports.
import { PRICE } from './paging.js';

export const SEARCH_ENDPOINT = 'content_analysis/search/live';
export const PAGE_TYPES = ['news', 'blogs', 'message-boards', 'organization', 'ecommerce'];
export const PAGE_SIZE = 100;
export const PRICE_SOURCE = PRICE.content;

const num = (v) => (v == null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));

// `keyword` may be an exact phrase: DataForSEO wants it wrapped in escaped double quotes, which in a JS string is
// literal " characters ("Acme Roofing"). A bare word is a stand-alone keyword.
export function searchTask({ keyword, pageTypes = [], mode = 'one_per_domain', excludeDomain = null, limit = PAGE_SIZE } = {}) {
  const kw = String(keyword || '').trim();
  const types = (pageTypes || []).filter((t) => PAGE_TYPES.includes(t));
  const task = { keyword: kw, search_mode: mode === 'as_is' ? 'as_is' : 'one_per_domain', limit, order_by: ['domain_rank,desc'], rank_scale: 'one_thousand' };
  if (types.length) task.page_type = types;
  const ex = String(excludeDomain || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
  if (ex) task.filters = ['main_domain', '<>', ex];
  return task;
}

// Mention terms for a project: the quoted brand name stays an exact phrase; the bare domain is a plain keyword.
export function mentionTasks(terms, ownDomain, opts = {}) {
  return [...new Set((terms || []).map((t) => String(t || '').trim()).filter(Boolean))].map((term) => ({ term, task: searchTask({ keyword: term, mode: 'one_per_domain', excludeDomain: ownDomain, ...opts }) }));
}

// connotation_types = { positive, negative, neutral } probabilities for the citation. The label is the largest of the
// three; when the provider gave none, it is null (never guessed).
export function dominantSentiment(types) {
  if (!types || typeof types !== 'object') return null;
  let best = null;
  for (const k of ['positive', 'negative', 'neutral']) {
    const v = num(types[k]);
    if (v != null && (!best || v > best.score)) best = { label: k, score: Math.round(v * 100) / 100 };
  }
  return best;
}

const dateOnly = (v) => { if (!v) return null; const d = new Date(String(v).replace(' +00:00', 'Z').replace(' ', 'T')); return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10); };

// One citation as a table row. Rank fields are on DataForSEO's 0-1000 scale; Authority is rank / 10 like every other RankHub page.
export function citationRow(it) {
  const ci = it?.content_info || {};
  const sent = dominantSentiment(ci.connotation_types);
  const rank = num(it?.domain_rank);
  const snippet = String(ci.snippet || '').replace(/\s+/g, ' ').trim();
  return {
    url: it?.url || null,
    domain: it?.main_domain || it?.domain || null,
    title: ci.main_title || ci.title || null,
    snippet: snippet ? snippet.slice(0, 280) : null,
    authority: rank == null ? null : Math.min(100, Math.round(rank / 10)),
    pageTypes: Array.isArray(it?.page_types) ? it.page_types : [],
    sentiment: sent ? sent.label : null,
    sentimentScore: sent ? sent.score : null,
    published: dateOnly(ci.date_published),
    spam: num(it?.spam_score),
    country: it?.country || null,
    language: ci.language || it?.language || null,
  };
}

// A page worth a link ask: not spammy (backlink spam score under 50, the same cut the link pages use) and a news,
// blog or organization page. A rule, shown on the page, not a prediction.
export const PROSPECT_SPAM_MAX = 50;
export function prospectFlag(row) {
  if (row.spam != null && row.spam >= PROSPECT_SPAM_MAX) return 'spam score high';
  if (row.pageTypes.length && !row.pageTypes.some((t) => ['news', 'blogs', 'organization'].includes(t))) return 'not a news, blog or organization page';
  return '';
}

export function sentimentCounts(rows) {
  const out = { positive: 0, negative: 0, neutral: 0, unknown: 0 };
  for (const r of rows) out[r.sentiment || 'unknown']++;
  return out;
}
