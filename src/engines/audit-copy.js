// Issue rows as sentences: "12 pages have no meta description." One template per rule, singular and
// plural agree with the count. A rule without a template falls back to "<count> x <title>".
import { ruleById } from './rules.js';
import { EXTRA_SENTENCES } from './audit-copy-extra.js';

const p = (n, one, many) => (n === 1 ? one : many);

const T = {
  http_error: (n) => `${n} ${p(n, 'page returns', 'pages return')} a 4xx or 5xx error.`,
  fetch_failed: (n) => `${n} ${p(n, 'page could', 'pages could')} not be fetched at all.`,
  redirect_chain: (n) => `${n} ${p(n, 'URL redirects', 'URLs redirect')} through more than one hop.`,
  redirect_to_error: (n) => `${n} ${p(n, 'redirect ends', 'redirects end')} on an error page.`,
  redirect_loop: (n) => `${n} ${p(n, 'URL loops', 'URLs loop')} in redirects and never resolve.`,
  title_missing: (n) => `${n} ${p(n, 'page has', 'pages have')} no title.`,
  title_long: (n) => `${n} ${p(n, 'title is', 'titles are')} longer than 60 characters and will be cut off.`,
  title_short: (n) => `${n} ${p(n, 'title is', 'titles are')} under 20 characters.`,
  title_duplicate: (n) => `${n} ${p(n, 'page shares', 'pages share')} a title with another page.`,
  description_missing: (n) => `${n} ${p(n, 'page has', 'pages have')} no meta description.`,
  description_long: (n) => `${n} meta ${p(n, 'description is', 'descriptions are')} over 160 characters.`,
  description_duplicate: (n) => `${n} ${p(n, 'page shares', 'pages share')} a meta description with another page.`,
  h1_missing: (n) => `${n} ${p(n, 'page has', 'pages have')} no H1.`,
  h1_multiple: (n) => `${n} ${p(n, 'page has', 'pages have')} more than one H1.`,
  img_alt_missing: (n) => `${n} ${p(n, 'page has', 'pages have')} images without alt text.`,
  thin_content: (n) => `${n} ${p(n, 'page has', 'pages have')} under 200 words of text.`,
  http_links: (n) => `${n} ${p(n, 'page links', 'pages link')} to http:// URLs from an https site.`,
  mixed_content: (n) => `${n} ${p(n, 'page loads', 'pages load')} insecure http resources on an https page.`,
  canonical_missing: (n) => `${n} ${p(n, 'page has', 'pages have')} no canonical link.`,
  canonical_other: (n) => `${n} ${p(n, 'page names', 'pages name')} a different URL as canonical.`,
  noindex: (n) => `${n} ${p(n, 'page is', 'pages are')} set to noindex.`,
  broken_internal_link: (n) => `${n} internal ${p(n, 'link points', 'links point')} at a page that errors.`,
  page_too_large: (n) => `${n} ${p(n, 'page is', 'pages are')} over 3 MB of HTML.`,
  slow_ttfb: (n) => `${n} ${p(n, 'page takes', 'pages take')} over 1.5 seconds to start responding.`,
  viewport_missing: (n) => `${n} ${p(n, 'page has', 'pages have')} no mobile viewport tag.`,
  lang_missing: (n) => `${n} ${p(n, 'page has', 'pages have')} no language set on the html element.`,
  orphan_page: (n) => `${n} ${p(n, 'page has', 'pages have')} no internal links pointing to ${p(n, 'it', 'them')}.`,
  robots_missing: () => 'The site has no robots.txt.',
  sitemap_missing: () => 'The site has no sitemap.xml.',
  structured_data_missing: (n) => `${n} ${p(n, 'page has', 'pages have')} no structured data.`,
  jsonld_invalid: (n) => `${n} ${p(n, 'page has', 'pages have')} JSON-LD that does not parse.`,
  jsonld_unknown_type: (n) => `${n} ${p(n, 'page uses', 'pages use')} a JSON-LD type we do not recognise.`,
  tls_problem: () => 'The HTTPS certificate or protocol has a problem.',
  tls_expiring: () => 'The HTTPS certificate expires within 14 days.',
  hsts_missing: () => 'The site does not send an HSTS header.',
  hreflang_invalid: (n) => `${n} ${p(n, 'page has', 'pages have')} a malformed hreflang code.`,
  hreflang_no_return: (n) => `${n} hreflang ${p(n, 'link has', 'links have')} no return link.`,
  ...EXTRA_SENTENCES, // lane S1
};

export function issueSentence(ruleId, count) {
  const f = T[ruleId];
  if (f) return f(count);
  const r = ruleById(ruleId);
  return `${count} x ${r ? r.title : ruleId}.`;
}

export const SENTENCE_RULE_IDS = Object.keys(T);

// The drawer text: why it matters, the fix, and where in RankHub to keep watching it.
export function howToFix(ruleId) {
  const r = ruleById(ruleId);
  if (!r) return null;
  return { why: r.why, fix: r.fix, verify: 'Fix it, press Rerun, and this row moves to Passed checks.' };
}
