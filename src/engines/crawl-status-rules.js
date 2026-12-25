// Site Audit checks for crawl status (flag: config.seo.auditExtras, default off). They read what the crawl already
// stored and change no crawl behaviour and no score.
//   rate_limited_page a page whose stored response was 429 (warning; replaces http_error while the flag is on)
//   blocked_page      a note: the site refused the crawler (401, 403, or a bot-check page served with 2xx).
//                     Severity 'note' carries no weight in the health score. A 401 or 403 keeps its http_error.
//   crawl_page_limit  the crawl reached its page limit and URLs were left unread in the queue (notice)
// Ported logic: classify-fetch.ts and the issue ids from open-seo (MIT, Copyright (c) 2026 Ben Senescu,
// commit 4fa42c879fd26657aec3472dcf44f08226816df3). Wording is ours.
// Pure: no I/O. rules.js merges CRAWL_STATUS_RULES into RULES only when the flag is on.

const R = (id, severity, theme, title, why, fix) => ({ id, severity, theme, title, why, fix });

export const CRAWL_STATUS_RULES = [
  R('blocked_page', 'note', 'crawlability', 'Site refuses the crawler (401, 403 or a bot check)', 'The page could not be read, so this audit cannot see its content, and search engines may be turned away the same way. Shown as a note: it does not change the health score.', 'Allow public pages for search engine crawlers, or check the firewall and bot rules for this URL.'),
  R('rate_limited_page', 'warning', 'crawlability', 'Site answers 429 Too Many Requests', 'The site asked the crawler to slow down, so the page was not read. Search engines that get the same answer may skip it.', 'Raise the rate limit for search engine crawlers, or review server or CDN rules that throttle requests.'),
  R('crawl_page_limit', 'notice', 'crawlability', 'Audit reached its page limit', 'More pages were found than one crawl reads, so some pages were not audited.', 'Raise the page limit for this plan, or check that the sitemap lists the pages that matter most.'),
];

export const CRAWL_STATUS_RULE_THEME = Object.fromEntries(CRAWL_STATUS_RULES.map((r) => [r.id, r.theme]));

// A title that a bot-check interstitial serves with HTTP 200.
const CHALLENGE_TITLE = /^\s*(just a moment\.\.\.|attention required! \| cloudflare|one moment, please\.\.\.|verifying you are human)\s*$/i;

/** 'rate_limited' | 'blocked' | null for one fetched page record (status, title). */
export function pageRefusal(page) {
  const status = Number(page?.status) || 0;
  if (status === 429) return 'rate_limited';
  if (status === 401 || status === 403) return 'blocked';
  if (status >= 200 && status < 300 && page.title && CHALLENGE_TITLE.test(String(page.title))) return 'blocked';
  return null;
}

/**
 * Site-level issues from the crawl summary: crawl_page_limit only when the crawl reached its page limit AND
 * URLs were left unread (summary.unreadUrls, counted from the queue by the audit job). Returns [{ruleId, severity, url, detail}].
 */
export function crawlStatusIssues({ summary = {}, home = '' } = {}) {
  const out = [];
  if (summary.crawlCapped && Number(summary.unreadUrls || 0) > 0) out.push({ ruleId: 'crawl_page_limit', severity: 'notice', url: home || summary.home || '', detail: null });
  return out;
}
