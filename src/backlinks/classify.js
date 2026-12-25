// Backlink spam classifier, loosened (Marcos 10/02): only CLEAR cases are spam, borderline is "review",
// never auto-spam. Pure function, no I/O. Each rule is tested on its own (test/backlinks.classify.test.js).
//
// classify({ sourceUrl, sourceDomain, title, text, externalLinks }) -> { class: 'ok'|'review'|'spam', rule, reason }

// Known SEO-stats / site-info scrapers: auto-generated "about this website" pages that link every domain.
export const SEO_STATS_HOSTS = [
  'sitelike.org', 'seo-revealed.club', 'bye.fyi', 'hypestat.com', 'websiteoutlook.com', 'statshow.com',
  'siteprice.org', 'sitevaluecalculator.com', 'website-value.net', 'webstatsdomain.org', 'siteinfo.com',
  'urlm.co', 'site-stats.org', 'similarsites.com', 'isitdownrightnow.com', 'downforeveryoneorjustme.com',
  'domaintools.com', 'whois.com', 'whoisds.com', 'websitedown.info', 'seoprofiler.com', 'woorank.com',
  'seositecheckup.com', 'checkpagerank.net', 'robtex.com', 'site-analyzer.com', 'pagesinventory.com',
  'aboutus.com', 'siteslike.com', 'sur.ly', 'webrate.org', 'websiteinformer.com', 'domainsigma.com',
  'tntcode.com', 'visualvisitor.com', 'a-better-place.com', 'rankchart.org', 'serpbook.com', 'ipaddress.com',
  'coldlytics.com', 'seolium.com', 'scamadviser.com', 'scam-detector.com', 'scamdoc.com', 'trustscam.com', 'gridinsoft.com', 'urlvoid.com', 'isitlegit.org',
];

// Marcos's own properties: links between them are real but not independent (reported separately, never spam).
export const OWN_NETWORK = ['acmeroofing.example', 'acmeproperty.example', 'acmerepair.example', 'acmefacilities.example', 'acmefacilities.example', 'acmelistings.example', 'acmelistings.example', 'ops.example.com', 'acmelistings.example',
  // rank-and-rent sites and the retired WSG site: they print Marcos's phone (555) 010-0100, measured 10/02
  'acmedecks.example', 'acmetrees.example', 'acmemasonry.example', 'acmetrees-south.example', 'acmecommercialroof.example', 'legacyservices.example'];

// BUG-066: link farms that print every domain they can find (seen in CRR's backlink gap, 2026-09). Spam on sight.
export const LINK_FARM_HOSTS = ['backlinkmaker.link', 'backlinkspace.link', 'backlinkwizards.link', 'trafficforseo.link', 'advanced-seo.link',
  'youseotools.link', 'imperiousseo.link', 'freesimpleseo.link', 'seobacklinks.link', 'backlinkfree.link', 'linkbuildingseo.link'];
// The same shape under any name: an SEO / backlink / traffic word in the host on a throwaway TLD.
export const FARM_HOST_RX = /(?:^|[.-])[a-z0-9-]*(?:backlinks?|seo|traffic|linkbuild(?:ing)?|rank(?:ing)?boost)[a-z0-9-]*\.(?:link|xyz|top|shop|site|online|click|space|website|icu|buzz|info|pro|store)$/i;

// Search engine result pages are not link sources (a SERP that prints our name is not a mention to pitch).
export const SEARCH_HOSTS = ['bing.com', 'google.com', 'duckduckgo.com', 'search.yahoo.com', 'yandex.com', 'baidu.com'];

const FARM_TLDS = ['shop', 'xyz', 'top', 'icu', 'click', 'buzz'];
const ODD_CCTLDS = ['ru', 'cn', 'tk', 'ml', 'ga', 'cf', 'gq', 'su', 'pw', 'ws'];

export const RX = {
  // Casino / betting / pharma / adult. Word-bounded so "pharmacy" in "Kroger pharmacy hours" is still caught
  // only with a pharma-spam word, not the bare word.
  vice: /\b(casino|slots?\s?online|online\s?slots?|sportsbook|betting\s?tips|poker\s?online|bitcoin\s?casino|viagra|cialis|levitra|kamagra|tramadol|xanax|buy\s?(?:valium|oxycodone|adderall)|online\s?pharmacy|porn|xxx|escort(?:s|\s?service)|camgirls?|hentai|onlyfans\s?leaks?)\b/i,
  viceHost: /(casino|slots|betting|poker|viagra|cialis|pharma(?:cy)?-?online|porn|xxx|escort|sexcam)/i,
  freeList: /\bfree\s+(?:dofollow\s+|high\s+(?:da|pr)\s+)?(?:backlinks?|link|links|seo|directory|directories|social\s?bookmarking|profile\s?creation)\s*(?:submission\s+)?(?:sites?\s*)?(?:list|lists)\b|\b(?:backlink|directory|bookmarking)\s+(?:sites?\s+)?list\s+\d{4}\b|free-backlinks?|backlink-list|directory-submission-sites/i,
  sellerPriced: /\b(?:buy\s+(?:quality\s+|cheap\s+|high\s+da\s+)?backlinks?|backlinks?\s+for\s+sale|sell(?:ing)?\s+backlinks?|link\s+packages?|(?:guest\s+post|sponsored\s+post|link\s+insertion)s?[^.\n]{0,60}(?:\$\s?\d+|\d+\s?(?:usd|\$)|price|pricing))\b/i,
  writeForUs: /\b(?:write\s+for\s+us|submit\s+a\s+guest\s+post|guest\s+post(?:ing)?\s+guidelines|accepting\s+guest\s+posts)\b/i,
  statsPage: /\b(?:website\s+(?:worth|value|is\s+worth)|site\s+(?:worth|value|stats|statistics|info)|worth\s+\$\s?[\d,]+|estimated\s+(?:site|website)\s+value|is\s+.{1,60}\s+down\s+right\s+now|similar\s+sites\s+like)\b/i,
  statsPath: /\/(?:site|website|domain|www)[-_/]?(?:info|stats|worth|value|analysis|report)\/|\/(?:sites?-like|similar-to|is-it-down)\//i,
  generatedHost: /^(?:[a-z]{1,4}\d{3,}[a-z0-9]*|\d+[a-z]+\d+[a-z0-9]*|(?=[a-z0-9]*\d)[a-z0-9]{12,})\./i,
};

const tldOf = (host) => String(host || '').toLowerCase().split('.').pop();
const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; } };
const onHostList = (host, list) => list.some((h) => host === h || host.endsWith(`.${h}`));

export function classify({ sourceUrl = '', sourceDomain = '', title = '', text = '', externalLinks = null } = {}) {
  const host = (sourceDomain || hostOf(sourceUrl)).toLowerCase().replace(/^www\./, '');
  const url = String(sourceUrl || '');
  const t = String(title || '');
  const body = String(text || '').slice(0, 20000);
  const hay = `${t}\n${url}`;
  const ext = Number.isFinite(Number(externalLinks)) && externalLinks != null ? Number(externalLinks) : null;
  const tld = tldOf(host);

  if (onHostList(host, OWN_NETWORK)) return { class: 'ok', rule: 'own-network', reason: 'own network (a Marcos property): real, not independent' };

  if (onHostList(host, SEARCH_HOSTS)) return { class: 'review', rule: 'search-page', reason: 'search engine page, not a link source' };

  // 1. Casino / betting / pharma / adult.
  if (RX.viceHost.test(host)) return { class: 'spam', rule: 'vice', reason: `casino/pharma/adult word in the host (${host})` };
  if (RX.vice.test(hay)) return { class: 'spam', rule: 'vice', reason: 'casino/pharma/adult words in the title or URL' };
  if (RX.vice.test(body) && (body.match(new RegExp(RX.vice.source, 'gi')) || []).length >= 3) return { class: 'spam', rule: 'vice', reason: 'casino/pharma/adult words repeated in the page text' };

  // 1b. Known link farms (BUG-066): listed hosts, and SEO/backlink-word hosts on throwaway TLDs.
  if (onHostList(host, LINK_FARM_HOSTS)) return { class: 'spam', rule: 'link-farm', reason: `${host} is a known link farm` };
  if (FARM_HOST_RX.test(host)) return { class: 'spam', rule: 'link-farm', reason: `${host}: SEO/backlink words in a throwaway-TLD host (link-farm shape)` };

  // 2. SEO-stats scrapers.
  if (onHostList(host, SEO_STATS_HOSTS)) return { class: 'spam', rule: 'seo-stats', reason: `${host} is an SEO-stats / site-info scraper` };
  if (RX.statsPath.test(url) || RX.statsPage.test(t)) return { class: 'spam', rule: 'seo-stats', reason: 'site-worth / site-stats / similar-sites page' };

  // 3. "Free list" pages.
  if (RX.freeList.test(hay)) return { class: 'spam', rule: 'free-list', reason: 'free backlink / directory list page' };

  // 4. Link sellers (priced).
  if (RX.sellerPriced.test(hay) || RX.sellerPriced.test(body)) return { class: 'spam', rule: 'link-seller', reason: 'sells links or priced guest/sponsored posts' };

  // 5. .shop/.xyz-type link farms: TLD + a farm signal = spam; TLD alone = review.
  if (FARM_TLDS.includes(tld)) {
    if ((ext != null && ext >= 100) || RX.generatedHost.test(host)) return { class: 'spam', rule: 'farm-tld', reason: `.${tld} host with a link-farm signal (${ext != null && ext >= 100 ? `${ext} external links` : 'generated host name'})` };
    return { class: 'review', rule: 'farm-tld', reason: `.${tld} host, no clear link-farm signal` };
  }

  // Borderline -> review, never spam.
  if (RX.writeForUs.test(hay) || RX.writeForUs.test(body)) return { class: 'review', rule: 'guest-post', reason: '"write for us" / guest post page without a price' };
  if (ext != null && ext >= 300) return { class: 'review', rule: 'many-links', reason: `${ext} external links on one page` };
  if (ODD_CCTLDS.includes(tld)) return { class: 'review', rule: 'odd-cctld', reason: `.${tld} host with no local relevance` };

  return { class: 'ok', rule: null, reason: null };
}

// Domain-only variant for seeds that have no page yet (Semrush top-10, GSC sites, Common Crawl hosts).
export function classifyDomain(domain) {
  return classify({ sourceDomain: domain, sourceUrl: `https://${domain}/` });
}
