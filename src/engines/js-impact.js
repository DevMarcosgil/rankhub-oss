// JS Impact: does the page depend on JavaScript to show its content? A sample of pages is rendered twice
// through DataForSEO on_page/instant_pages (enable_javascript false, then true) and the visible word
// count, internal link count and H1 are compared. Paid, so it runs only on an explicit Run and is
// priced first. Field paths follow the on_page instant_pages docs (result[0].items[0].meta).
import { PRICE_ESTIMATE } from '../data/dataforseo.js';

export const JS_ENDPOINT = 'on_page/instant_pages';
export const JS_SAMPLE_MAX = 5;
// With the project setting audit_js_render on, the owner may render a larger sample (as a background job, still Run + quote).
export const JS_CRAWL_MAX = 25;

// Ceiling, not a quote: list price per instant_pages call x two renders per page.
export function estimateJsImpactCost(nPages) {
  return Math.round(nPages * 2 * (PRICE_ESTIMATE[JS_ENDPOINT] ?? 0.002) * 100000) / 100000;
}

// Sample: home first, then the most-linked shallow pages. Deterministic: same crawl, same sample.
export function pickSample(pages, n = 3, max = JS_SAMPLE_MAX) {
  const ok = pages.filter((p) => p.status >= 200 && p.status < 300 && !p.error && !p.noindex);
  return ok.sort((a, b) => a.depth - b.depth || b.wordCount - a.wordCount || a.url.localeCompare(b.url)).slice(0, Math.max(1, Math.min(max, n))).map((p) => p.url);
}

export function readMeta(item) {
  const m = item?.meta || {};
  return {
    words: m.content?.plain_text_word_count ?? null,
    internalLinks: m.internal_links_count ?? null,
    images: m.images_count ?? null,
    h1: (m.htags?.h1 || []).length,
    title: m.title || null,
  };
}

export function compare(without, withJs) {
  const delta = (a, b) => (a == null || b == null ? null : b - a);
  const words = delta(without.words, withJs.words);
  const links = delta(without.internalLinks, withJs.internalLinks);
  const pctWords = without.words > 0 && words != null ? Math.round((words / without.words) * 100) : (words > 0 ? 100 : 0);
  let verdict = 'same';
  if (words == null) verdict = 'unknown';
  else if (pctWords >= 30 || (without.words < 50 && withJs.words >= 150)) verdict = 'needs JavaScript';
  else if (pctWords >= 10 || (links != null && links >= 5)) verdict = 'partly JavaScript';
  return { wordsDelta: words, linksDelta: links, wordsPct: pctWords, verdict };
}

export async function runJsImpact(dfs, urls) {
  const rows = [];
  let cost = 0;
  let cached = true;
  for (const url of urls) {
    const a = await dfs.call(JS_ENDPOINT, { url, enable_javascript: false }, { ttlDays: 7 });
    const b = await dfs.call(JS_ENDPOINT, { url, enable_javascript: true }, { ttlDays: 7 });
    cost += Number(a.cost || 0) + Number(b.cost || 0);
    cached = cached && a.cached && b.cached;
    const without = readMeta(a.result?.[0]?.items?.[0]);
    const withJs = readMeta(b.result?.[0]?.items?.[0]);
    rows.push({ url, without, withJs, ...compare(without, withJs) });
  }
  return { rows, cost: Math.round(cost * 100000) / 100000, cached, fetchedAt: new Date().toISOString() };
}
