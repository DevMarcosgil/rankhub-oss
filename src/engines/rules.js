// Site Audit rules. Pure: evaluate() takes the crawl (pages, links, summary) and
// returns issues; healthScore() turns issues into the documented 0-100 score;
// diffIssues() compares two crawls.
//
// HEALTH SCORE
//   score = 100 - 8.33 x (P / N), clamped to [0, 100]
//   N = HTML pages fetched with a 2xx status (minimum 1)
//   P = sum over rules of  min(count_r, N) x w(severity_r)
//       w = error 3, warning 1, notice 0.25
//       count_r = number of DISTINCT URLs carrying rule r, so a page with 40
//                 images missing alt counts once for that rule, and no rule can
//                 contribute more than w x N.
//   8.33 = 100 / 12: four errors on every page scores 0; one error on every
//   page scores 75; one warning on every page 91.7; one notice on every page 97.9.
//   Site-level rules (robots.txt, sitemap.xml) count as one URL.
export const WEIGHTS = { error: 3, warning: 1, notice: 0.25 };
export const SCALE = 100 / 12;

import { EXTRA_RULES, EXTRA_RULE_THEME, evaluateExtra } from './rules-extra.js';
import { config } from '../config.js';
import { CRAWL_STATUS_RULES, CRAWL_STATUS_RULE_THEME, pageRefusal, crawlStatusIssues } from './crawl-status-rules.js';

// config.seo.auditExtras (default off): the crawl-status rules are listed and evaluated only when on.
const CRAWL_STATUS_ON = !!config.seo?.auditExtras;

const BASE_RULES = [
  { id: 'http_error', severity: 'error', title: 'Page returns 4xx or 5xx', why: 'Visitors and crawlers hit a dead end; the URL wastes crawl budget and any links pointing at it.', fix: 'Restore the page, or 301 it to the closest live page and update internal links.' },
  { id: 'fetch_failed', severity: 'error', title: 'Page could not be fetched', why: 'Timeouts and connection errors mean crawlers give up before indexing.', fix: 'Check the server, DNS and TLS for this URL; retry the crawl once it responds.' },
  { id: 'redirect_chain', severity: 'warning', title: 'Redirect chain (more than 1 hop)', why: 'Every hop costs a round trip and dilutes link signals; some crawlers stop after a few.', fix: 'Point the first URL straight at the final destination.' },
  { id: 'redirect_to_error', severity: 'error', title: 'Redirect ends in 4xx or 5xx', why: 'The redirect promises a page that is not there.', fix: 'Retarget the redirect to a live page or remove the redirect.' },
  { id: 'redirect_loop', severity: 'error', title: 'Redirect loop or too many redirects', why: 'The URL never resolves to content.', fix: 'Break the loop so the URL resolves in one hop.' },
  { id: 'title_missing', severity: 'error', title: 'Title missing', why: 'The title is the headline of the search result and the strongest on-page relevance signal.', fix: 'Add a unique, descriptive title of 20-60 characters.' },
  { id: 'title_long', severity: 'warning', title: 'Title over 60 characters', why: 'Long titles get truncated in results, so the end is never seen.', fix: 'Trim to 60 characters, keeping the main phrase near the start.' },
  { id: 'title_short', severity: 'notice', title: 'Title under 20 characters', why: 'Very short titles rarely describe the page well enough to earn the click.', fix: 'Expand with the page topic and the location or brand.' },
  { id: 'title_duplicate', severity: 'warning', title: 'Duplicate title', why: 'Identical titles make pages compete with each other and look like duplicates.', fix: 'Give each page a title that says what only that page covers.' },
  { id: 'description_missing', severity: 'warning', title: 'Meta description missing', why: 'Without one, the search engine picks a snippet for you, often a poor one.', fix: 'Write a 70-160 character summary that earns the click.' },
  { id: 'description_long', severity: 'notice', title: 'Meta description over 160 characters', why: 'It gets cut off in results.', fix: 'Trim to 160 characters.' },
  { id: 'description_duplicate', severity: 'warning', title: 'Duplicate meta description', why: 'Identical descriptions hint at duplicate pages and waste the snippet.', fix: 'Write one description per page.' },
  { id: 'h1_missing', severity: 'warning', title: 'H1 missing', why: 'The H1 tells readers and crawlers what the page is about.', fix: 'Add one H1 that matches the page topic.' },
  { id: 'h1_multiple', severity: 'notice', title: 'More than one H1', why: 'Several H1s blur the main topic.', fix: 'Keep one H1; demote the rest to H2.' },
  { id: 'img_alt_missing', severity: 'warning', title: 'Images without alt text', why: 'Alt text is how image search and screen readers understand the picture.', fix: 'Add a short alt attribute to every content image; use alt="" for decoration.' },
  { id: 'thin_content', severity: 'warning', title: 'Thin content (under 200 words)', why: 'Pages with little text rarely satisfy a query and are often left out of the index.', fix: 'Add useful text, or merge the page into a fuller one.' },
  { id: 'http_links', severity: 'warning', title: 'Links to http:// pages on an https site', why: 'They send visitors through an extra redirect and leak the secure context.', fix: 'Update internal links to https://.' },
  { id: 'mixed_content', severity: 'error', title: 'Mixed content (http resources on an https page)', why: 'Browsers block or warn on insecure scripts and images, breaking the page.', fix: 'Load every script, stylesheet, image and frame over https.' },
  { id: 'canonical_missing', severity: 'notice', title: 'Canonical missing', why: 'Without a canonical, parameter and trailing-slash variants can split signals.', fix: 'Add a self-referencing canonical link.' },
  { id: 'canonical_other', severity: 'notice', title: 'Canonical points to another URL', why: 'This page asks not to be indexed in favour of another; fine if intended.', fix: 'Confirm the target is the page you want ranked.' },
  { id: 'noindex', severity: 'warning', title: 'Page is noindex', why: 'The page is excluded from search; fine for utility pages, a problem for money pages.', fix: 'Remove the noindex if the page should rank.' },
  { id: 'broken_internal_link', severity: 'error', title: 'Broken internal link', why: 'A link to a 4xx/5xx page on your own site.', fix: 'Fix or remove the link.' },
  { id: 'page_too_large', severity: 'warning', title: 'Page over 3MB', why: 'Huge HTML is slow to download and may be truncated by crawlers.', fix: 'Move inline data out of the HTML; lazy-load below the fold.' },
  { id: 'slow_ttfb', severity: 'warning', title: 'Time to first byte over 1.5s', why: 'Slow server response hurts every other speed metric and crawl rate.', fix: 'Add caching, fix slow queries, or upgrade hosting.' },
  { id: 'viewport_missing', severity: 'warning', title: 'Viewport meta missing', why: 'Without it the page is not mobile-friendly, and indexing is mobile-first.', fix: 'Add <meta name="viewport" content="width=device-width, initial-scale=1">.' },
  { id: 'lang_missing', severity: 'notice', title: 'html lang attribute missing', why: 'Screen readers and translation tools need the language.', fix: 'Add lang="en" (or the page language) on the html element.' },
  { id: 'orphan_page', severity: 'warning', title: 'Orphan page (no internal links to it)', why: 'Only the sitemap points here, so it receives no internal link equity and is easy to miss.', fix: 'Link to it from a relevant page or the navigation.' },
  { id: 'robots_missing', severity: 'notice', title: 'robots.txt missing', why: 'Not fatal, but a 404 here means you cannot steer crawlers or declare the sitemap.', fix: 'Add /robots.txt with a Sitemap: line.' },
  { id: 'sitemap_missing', severity: 'warning', title: 'sitemap.xml missing', why: 'A sitemap is the fastest way to tell search engines what to index.', fix: 'Publish /sitemap.xml and reference it from robots.txt.' },
  { id: 'structured_data_missing', severity: 'notice', title: 'No structured data', why: 'Schema markup unlocks rich results and helps machines understand the page.', fix: 'Add JSON-LD for the page type (LocalBusiness, Article, Product...).' },
  { id: 'jsonld_invalid', severity: 'warning', title: 'Structured data (JSON-LD) does not parse', why: 'A JSON-LD block with a syntax error is ignored entirely, so the rich result it was meant to earn never appears.', fix: 'Validate the block with a JSON linter or the Rich Results Test; usual culprits are trailing commas and unescaped quotes.' },
  { id: 'jsonld_unknown_type', severity: 'notice', title: 'JSON-LD uses a type outside our schema.org list', why: 'A misspelt or invented @type is ignored by search engines. Rare but valid types can trigger this; check the spelling against schema.org.', fix: 'Use the exact schema.org type name (case-sensitive), for example LocalBusiness, RoofingContractor, FAQPage.' },
  { id: 'tls_problem', severity: 'error', title: 'HTTPS certificate or protocol problem', why: 'An untrusted, expired or outdated-protocol certificate makes browsers show a full-page warning, and crawlers may drop the site.', fix: 'Renew or reissue the certificate for the exact host name, and allow TLS 1.2 or newer only.' },
  { id: 'tls_expiring', severity: 'warning', title: 'HTTPS certificate expires within 14 days', why: 'When it lapses, every visitor gets a browser warning.', fix: 'Renew the certificate now and turn on auto-renewal.' },
  { id: 'hsts_missing', severity: 'notice', title: 'HSTS header missing', why: 'Without Strict-Transport-Security, a first visit can still be downgraded to http.', fix: 'Send Strict-Transport-Security: max-age=31536000; includeSubDomains once every subdomain works on https.' },
  { id: 'hreflang_invalid', severity: 'warning', title: 'Invalid hreflang code', why: 'Malformed codes are ignored, so the alternates do nothing.', fix: 'Use ISO 639-1 language (and optional ISO 3166-1 region) codes, e.g. en, en-US, x-default.' },
  { id: 'hreflang_no_return', severity: 'warning', title: 'hreflang without a return link', why: 'Alternates must point at each other; a one-way link is dropped.', fix: 'Add the reciprocal hreflang link on the target page.' },
];

// 37 base rules above + the lane S1 rules in rules-extra.js (theme lives in RULE_THEME, not on the rule).
export const RULES = [...BASE_RULES, ...EXTRA_RULES.map(({ theme, ...r }) => r), ...(CRAWL_STATUS_ON ? CRAWL_STATUS_RULES.map(({ theme, ...r }) => r) : [])];

const RULE_BY_ID = new Map(RULES.map((r) => [r.id, r]));
export function ruleById(id) { return RULE_BY_ID.get(id) || null; }

const HREFLANG_RE = /^(x-default|[a-z]{2,3}(-[a-z]{2}|-[0-9]{3}|-[a-z]{4})?(-[a-z]{2})?)$/i;

function stripSlash(u) {
  return String(u || '').replace(/\/+$/, '');
}

function isHome(url, home) {
  return stripSlash(url).toLowerCase() === stripSlash(home).toLowerCase();
}

/**
 * evaluate({ pages, links, summary })
 *   pages: [{ url, finalUrl, status, error, ttfbMs, bytes, redirectChain[], title, metaDescription,
 *            h1Count, wordCount, canonical, noindex, viewport, lang, hreflang[], imagesNoAlt,
 *            httpLinks, mixedContent, structuredData, tooLarge }]
 *   links: [{ from_url, to_url, internal }]
 *   summary: { home, robotsTxt: 'present'|'missing'|..., sitemap: 'present'|'missing' }
 * Returns [{ ruleId, severity, url, detail }]
 */
export function evaluate({ pages = [], links = [], summary = {}, external = [] } = {}) {
  const issues = [];
  const add = (ruleId, url, detail = null) => {
    const rule = RULE_BY_ID.get(ruleId);
    if (!rule) throw new Error(`unknown rule ${ruleId}`);
    issues.push({ ruleId, severity: rule.severity, url, detail });
  };
  const home = summary.home || pages[0]?.url || '';
  const byUrl = new Map();
  for (const p of pages) { byUrl.set(p.url, p); if (p.finalUrl) byUrl.set(p.finalUrl, p); }

  // Status of a target URL as the crawler saw it (follows the recorded redirect to its end).
  const statusOf = (url) => {
    const p = byUrl.get(url) || byUrl.get(stripSlash(url)) || byUrl.get(url + '/');
    if (!p) return null;
    return p.error ? 0 : p.status;
  };

  const okHtml = pages.filter((p) => p.status && p.status >= 200 && p.status < 300 && !p.error);

  // Duplicate detection across 2xx pages that are not redirected elsewhere.
  const titles = new Map();
  const descs = new Map();
  for (const p of okHtml) {
    if (p.noindex) continue;
    if (p.title) titles.set(p.title, (titles.get(p.title) || []).concat(p.url));
    if (p.metaDescription) descs.set(p.metaDescription, (descs.get(p.metaDescription) || []).concat(p.url));
  }

  for (const p of pages) {
    if (p.error && !p.status) { add('fetch_failed', p.url, p.error); continue; }
    if (p.redirectChain && p.redirectChain.length > 1) add('redirect_chain', p.url, `${p.redirectChain.length} hops -> ${p.finalUrl}`);
    if (p.error && /redirect/i.test(p.error)) { add('redirect_loop', p.url, p.error); continue; }
    if (CRAWL_STATUS_ON) {
      // 429 replaces http_error. A 401 or 403 keeps its http_error (score unchanged) and gets blocked_page as a note.
      const refusal = pageRefusal(p);
      if (refusal === 'rate_limited') { add('rate_limited_page', p.url, `HTTP ${p.status}`); continue; }
      if (refusal === 'blocked') {
        if (p.status >= 400) add('blocked_page', p.url, `HTTP ${p.status}`);
        else { add('blocked_page', p.url, `bot check page served with HTTP ${p.status}`); continue; }
      }
    }
    if (p.status >= 400) {
      if (p.redirectChain && p.redirectChain.length) add('redirect_to_error', p.url, `-> ${p.finalUrl} (${p.status})`);
      else add('http_error', p.url, `HTTP ${p.status}`);
      continue;
    }
    if (p.tooLarge) add('page_too_large', p.url, `${(p.bytes / 1048576).toFixed(1)} MB`);
    if (p.ttfbMs != null && p.ttfbMs > 1500) add('slow_ttfb', p.url, `${p.ttfbMs} ms`);
    if (!(p.status >= 200 && p.status < 300)) continue;
    if (p.tooLarge) continue; // nothing parsed

    if (!p.title) add('title_missing', p.url);
    else {
      if (p.title.length > 60) add('title_long', p.url, `${p.title.length} chars`);
      else if (p.title.length < 20) add('title_short', p.url, `${p.title.length} chars`);
      const dup = titles.get(p.title);
      if (dup && dup.length > 1 && !p.noindex) add('title_duplicate', p.url, `also on ${dup.filter((u) => u !== p.url).slice(0, 3).join(', ')}`);
    }
    if (!p.metaDescription) add('description_missing', p.url);
    else {
      if (p.metaDescription.length > 160) add('description_long', p.url, `${p.metaDescription.length} chars`);
      const dup = descs.get(p.metaDescription);
      if (dup && dup.length > 1 && !p.noindex) add('description_duplicate', p.url, `also on ${dup.filter((u) => u !== p.url).slice(0, 3).join(', ')}`);
    }
    if (p.h1Count === 0) add('h1_missing', p.url);
    else if (p.h1Count > 1) add('h1_multiple', p.url, `${p.h1Count} H1 tags`);
    if (p.imagesNoAlt > 0) add('img_alt_missing', p.url, `${p.imagesNoAlt} image(s)`);
    if (p.wordCount < 200) add('thin_content', p.url, `${p.wordCount} words`);
    if (p.httpLinks > 0) add('http_links', p.url, `${p.httpLinks} link(s)`);
    if (p.mixedContent > 0) add('mixed_content', p.url, `${p.mixedContent} resource(s)`);
    if (!p.canonical) add('canonical_missing', p.url);
    else if (stripSlash(p.canonical).toLowerCase() !== stripSlash(p.finalUrl || p.url).toLowerCase()) add('canonical_other', p.url, `-> ${p.canonical}`);
    if (p.noindex) add('noindex', p.url);
    if (!p.viewport) add('viewport_missing', p.url);
    if (!p.lang) add('lang_missing', p.url);
    if (!p.structuredData) add('structured_data_missing', p.url);
    if (p.jsonldInvalid > 0) add('jsonld_invalid', p.url, `${p.jsonldInvalid} block(s) fail to parse`);
    const unknown = (p.jsonldTypes || []).filter((t) => !SCHEMA_TYPES.has(String(t).replace(/^https?:\/\/schema\.org\//i, '')));
    if (unknown.length) add('jsonld_unknown_type', p.url, [...new Set(unknown)].slice(0, 5).join(', '));
    for (const h of p.hreflang || []) {
      if (!HREFLANG_RE.test(h.lang || '')) { add('hreflang_invalid', p.url, `"${h.lang}"`); continue; }
      if (!h.url) continue;
      const target = byUrl.get(h.url);
      if (!target) continue; // not crawled: cannot judge
      const back = (target.hreflang || []).some((t) => t.url && stripSlash(t.url) === stripSlash(p.finalUrl || p.url));
      if (!back && stripSlash(h.url) !== stripSlash(p.finalUrl || p.url)) add('hreflang_no_return', p.url, `${h.url} does not link back`);
    }
  }

  // Broken internal links: one issue per (from, to) pair, detail names the target.
  const seenBroken = new Set();
  for (const l of links) {
    if (!l.internal) continue;
    const st = statusOf(l.to_url);
    if (st == null) continue;
    if (st === 0 || st >= 400) {
      const k = `${l.from_url}\n${l.to_url}`;
      if (seenBroken.has(k)) continue;
      seenBroken.add(k);
      add('broken_internal_link', l.from_url, `-> ${l.to_url} (${st === 0 ? 'unreachable' : 'HTTP ' + st})`);
    }
  }

  // Orphans: crawled 2xx pages nobody links to (other than themselves), except the home page.
  const inbound = new Set();
  for (const l of links) if (l.internal && stripSlash(l.from_url) !== stripSlash(l.to_url)) inbound.add(stripSlash(l.to_url).toLowerCase());
  for (const p of okHtml) {
    if (isHome(p.url, home)) continue;
    const key = stripSlash(p.url).toLowerCase();
    const keyFinal = stripSlash(p.finalUrl || p.url).toLowerCase();
    if (!inbound.has(key) && !inbound.has(keyFinal)) add('orphan_page', p.url, 'no internal link points here');
  }

  // Site-level.
  if (summary.robotsTxt && summary.robotsTxt !== 'present') add('robots_missing', home || 'site', summary.robotsTxt);
  if (summary.sitemap && summary.sitemap !== 'present') add('sitemap_missing', home || 'site');
  // HTTPS probe (one per crawl, only when the home page is https).
  const tlsInfo = summary.tls;
  if (tlsInfo) {
    if (!tlsInfo.ok) add('tls_problem', home || 'site', tlsProblemDetail(tlsInfo));
    else if (tlsInfo.daysLeft != null && tlsInfo.daysLeft < 14) add('tls_expiring', home || 'site', `${tlsInfo.daysLeft} day(s) left`);
    if (!tlsInfo.error && !tlsInfo.hsts) add('hsts_missing', home || 'site');
  }

  for (const x of evaluateExtra({ pages, links, summary, external })) add(x.ruleId, x.url, x.detail);
  if (CRAWL_STATUS_ON) for (const x of crawlStatusIssues({ summary, home })) add(x.ruleId, x.url, x.detail);

  return issues;
}

function tlsProblemDetail(t) {
  if (t.error) return `TLS handshake failed: ${t.error}`;
  if (t.authorized === false) return `certificate not trusted: ${t.authError || 'unknown reason'}`;
  if (t.daysLeft != null && t.daysLeft < 0) return `certificate expired ${-t.daysLeft} day(s) ago`;
  if (t.weakProtocol) return `weak protocol ${t.protocol}`;
  return 'HTTPS probe failed';
}

// schema.org types accepted without comment. Anything else is a notice, not an error.
export const SCHEMA_TYPES = new Set('Thing Person Organization LocalBusiness Corporation NGO Store Restaurant Hotel Product ProductGroup Offer AggregateOffer AggregateRating Rating Review Article NewsArticle BlogPosting TechArticle Report ScholarlyArticle WebPage WebSite AboutPage ContactPage CollectionPage ItemPage FAQPage QAPage ProfilePage SearchResultsPage CheckoutPage RealEstateListing BreadcrumbList ListItem ItemList ImageObject VideoObject AudioObject MediaObject Event Place PostalAddress GeoCoordinates GeoShape OpeningHoursSpecification ContactPoint Question Answer HowTo HowToStep HowToSection HowToTool HowToSupply Recipe Course JobPosting Service ServiceChannel Brand SiteNavigationElement WPHeader WPFooter WPSideBar WPAdBlock SearchAction ReadAction EntryPoint PropertyValue QuantitativeValue MonetaryAmount PriceSpecification Dataset DataCatalog SoftwareApplication MobileApplication WebApplication Movie Book Clip Comment Message CreativeWork Photograph Blog Series Periodical TVSeries MusicRecording MusicAlbum RoofingContractor HomeAndConstructionBusiness GeneralContractor Electrician Plumber HVACBusiness HousePainter Locksmith MovingCompany RealEstateAgent AutoRepair AutoDealer FinancialService InsuranceAgency LegalService Attorney Dentist Physician MedicalBusiness MedicalOrganization HealthAndBeautyBusiness BeautySalon DaySpa ChildCare EducationalOrganization School CollegeOrUniversity FoodEstablishment CafeOrCoffeeShop BarOrPub Bakery LodgingBusiness SportsActivityLocation GymHealthClub AccountingService ProfessionalService SelfStorage TouristAttraction LandmarksOrHistoricalBuildings CivicStructure GovernmentOrganization Residence House Apartment SingleFamilyResidence Accommodation Vehicle Car Country State City AdministrativeArea Text URL Number Boolean Date DateTime Time Duration Distance Energy Mass Language Audience BusinessAudience PeopleAudience Demand Invoice Order OrderItem ParcelDelivery Reservation Ticket Trip Flight Airline Airport TrainStation BusStation ClaimReview Claim Certification Occupation EducationalOccupationalCredential ProgramMembership VirtualLocation WebPageElement Table Quotation Guide Drug MedicalCondition MedicalWebPage Menu MenuItem MenuSection NutritionInformation EmployerAggregateRating UserReview LearningResource Quiz SpeakableSpecification Code SoftwareSourceCode Legislation'.split(' '));

// See the formula at the top of this file.
export function healthScore(issues, pageCount) {
  const n = Math.max(1, Number(pageCount) || 0);
  const perRule = new Map();
  for (const i of issues) {
    if (!perRule.has(i.ruleId)) perRule.set(i.ruleId, new Set());
    perRule.get(i.ruleId).add(i.url);
  }
  let points = 0;
  for (const [ruleId, urls] of perRule) {
    const w = WEIGHTS[RULE_BY_ID.get(ruleId)?.severity] ?? 0;
    points += Math.min(urls.size, n) * w;
  }
  const score = 100 - SCALE * (points / n);
  return Math.max(0, Math.min(100, Math.round(score * 10) / 10));
}

export function countBySeverity(issues) {
  const out = { error: 0, warning: 0, notice: 0 };
  for (const i of issues) out[i.severity] = (out[i.severity] || 0) + 1;
  return out;
}

// New = in current, not in previous; fixed = in previous, not in current. Keyed by rule + url.
export function diffIssues(previous = [], current = []) {
  const key = (i) => `${i.ruleId}\n${i.url}`;
  const prev = new Set(previous.map(key));
  const cur = new Set(current.map(key));
  return {
    added: current.filter((i) => !prev.has(key(i))),
    fixed: previous.filter((i) => !cur.has(key(i))),
  };
}

export const HEALTH_SCORE_TEXT = 'Health score = 100 - 8.33 x (P / N), clamped to 0-100. N = HTML pages fetched with a 2xx status (minimum 1). P = sum over rules of min(distinct URLs carrying the rule, N) x weight, with weights error 3, warning 1, notice 0.25. A page with 40 images missing alt counts once for that rule. 8.33 = 100/12, so four errors on every page scores 0, one error on every page scores 75, one warning on every page 91.7. Site-level rules (robots.txt, sitemap.xml) count as one URL.';

// Thematic reports (Site Audit > Thematic). Every rule id belongs to exactly one theme; a test
// fails if a rule is added without one.
export const THEMES = [
  { key: 'crawlability', label: 'Crawlability' },
  { key: 'https', label: 'HTTPS' },
  { key: 'internal_seo', label: 'Internal SEO' },
  { key: 'performance', label: 'Performance' },
  { key: 'linking', label: 'Internal linking' },
  { key: 'international', label: 'International' },
  { key: 'markup', label: 'Markups' },
];
const BASE_THEME = {
  http_error: 'crawlability', fetch_failed: 'crawlability', redirect_chain: 'crawlability', redirect_to_error: 'crawlability', redirect_loop: 'crawlability',
  noindex: 'crawlability', canonical_missing: 'crawlability', canonical_other: 'crawlability', robots_missing: 'crawlability', sitemap_missing: 'crawlability',
  http_links: 'https', mixed_content: 'https', tls_problem: 'https', tls_expiring: 'https', hsts_missing: 'https',
  page_too_large: 'performance', slow_ttfb: 'performance', viewport_missing: 'performance',
  broken_internal_link: 'linking', orphan_page: 'linking',
  hreflang_invalid: 'international', hreflang_no_return: 'international', lang_missing: 'international',
  title_missing: 'internal_seo', title_long: 'internal_seo', title_short: 'internal_seo', title_duplicate: 'internal_seo', description_missing: 'internal_seo', description_long: 'internal_seo', description_duplicate: 'internal_seo',
  h1_missing: 'internal_seo', h1_multiple: 'internal_seo', img_alt_missing: 'internal_seo', thin_content: 'internal_seo', structured_data_missing: 'markup', jsonld_invalid: 'markup', jsonld_unknown_type: 'markup',
};
export const RULE_THEME = { ...BASE_THEME, ...EXTRA_RULE_THEME, ...(CRAWL_STATUS_ON ? CRAWL_STATUS_RULE_THEME : {}) };
export function themeOf(ruleId) { return RULE_THEME[ruleId] || null; }
