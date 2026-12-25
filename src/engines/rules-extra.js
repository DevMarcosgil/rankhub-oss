// Site Audit extra rules (lane S1, migration 249). 87 checks on top of the 37 base rules in rules.js.
// Pure: no I/O, no clock. rules.js merges EXTRA_RULES into RULES and calls evaluateExtra() from evaluate().
//
// Every rule reads data the crawl already holds: the base page columns, crawl_pages.extra (page-extras.js),
// crawl_links, and the crawl summary. A page recorded before migration 249 has no `extra`, and every rule that
// needs it skips that page, so an old crawl never gains or loses an issue by being re-evaluated.
//
// Wording is ours. "Required" schema fields follow Google's published structured-data requirements as we
// understand them; the table in SCHEMA_RULES was written from memory of those docs and was not re-fetched
// when this was written, so treat it as unconfirmed until checked against developers.google.com/search/docs/appearance/structured-data.
import { hamming } from './page-extras.js';

const R = (id, severity, theme, title, why, fix) => ({ id, severity, theme, title, why, fix });

export const EXTRA_RULES = [
  // ---- crawlability ----
  R('redirect_many_hops', 'error', 'crawlability', 'Redirect takes 4 or more hops', 'Past three hops many crawlers give up, and each extra hop adds a full round trip for visitors.', 'Collapse the chain so the first URL points straight at the final page, and update links that still use the old address.'),
  R('redirect_temporary', 'notice', 'crawlability', 'Page uses a temporary redirect (302, 303 or 307)', 'A temporary redirect tells search engines to keep the old URL, so the new address may not take over the ranking.', 'If the move is permanent, switch the redirect to 301 or 308.'),
  R('redirect_to_noindex', 'warning', 'crawlability', 'Redirect lands on a noindex page', 'The old URL passes visitors and links to a page that asks to stay out of search, so the link value goes nowhere.', 'Point the redirect at an indexable page, or remove noindex from the destination if it should rank.'),
  R('internal_link_redirect', 'notice', 'linking', 'Internal link points at a URL that redirects', 'Every click pays for an extra request, and the link passes its value through a hop it did not need.', 'Edit the link so it goes straight to the final address.'),
  R('canonical_chain', 'warning', 'crawlability', 'Canonical points at a page that has a different canonical', 'Search engines may ignore a canonical that leads to another canonical, so neither page is clearly chosen.', 'Make the canonical point at the final page, and make that page canonical to itself.'),
  R('canonical_conflict', 'warning', 'crawlability', 'Page gives two different canonicals', 'Two canonical signals (two tags, or the tag and the HTTP header) disagree, so the search engine picks one for you.', 'Keep one canonical per page and make the tag and the Link header match. Check SEO plugins for double output.'),
  R('canonical_to_error', 'error', 'crawlability', 'Canonical points at an error page', 'The page asks to be replaced by a URL that does not load, which can drop it from the index.', 'Point the canonical at a live page, or at the page itself.'),
  R('canonical_to_noindex', 'warning', 'crawlability', 'Canonical points at a noindex page', 'The page defers to a page that asks not to be indexed, so the content may disappear from search.', 'Point the canonical at an indexable page, or remove noindex from the target.'),
  R('canonical_to_redirect', 'warning', 'crawlability', 'Canonical points at a URL that redirects', 'The canonical names an address that is not the real one, which weakens the signal.', 'Use the final URL, after the redirect, as the canonical.'),
  R('canonical_http_on_https', 'warning', 'https', 'Canonical uses http:// on an https page', 'It tells search engines the insecure version is the preferred one.', 'Change the canonical to the https address.'),
  R('canonical_offsite', 'notice', 'crawlability', 'Canonical points to another website', 'The page hands its ranking to a different domain. Right for syndicated content, harmful if unintended.', 'Confirm the other domain is meant to rank. If not, make the canonical self-referencing.'),
  R('xrobots_noindex', 'notice', 'crawlability', 'noindex sent in the HTTP header', 'The page cannot be seen as noindex by reading its HTML, so it is easy to leave in place by accident after a launch.', 'If the page should rank, remove the X-Robots-Tag noindex in the server or plugin settings.'),
  R('nofollow_page', 'warning', 'crawlability', 'Meta robots says nofollow for the whole page', 'Every link on the page is told not to pass value, including links to your own pages.', 'Remove nofollow from the meta robots tag unless that is intentional.'),
  R('snippet_blocked', 'warning', 'crawlability', 'Page blocks its search snippet', 'nosnippet or max-snippet:0 removes the text under your title in results, which usually costs clicks.', 'Remove the directive unless you want no description shown.'),
  R('noindex_in_sitemap', 'warning', 'crawlability', 'Sitemap lists a noindex page', 'The sitemap says "index this" while the page says "do not", which wastes crawl effort and muddies the signal.', 'Remove the page from the sitemap, or remove noindex.'),
  R('sitemap_url_error', 'error', 'crawlability', 'Sitemap lists a URL that errors', 'Search engines are being told to index a page that does not load.', 'Remove the URL from the sitemap or restore the page.'),
  R('sitemap_url_redirect', 'warning', 'crawlability', 'Sitemap lists a URL that redirects', 'The sitemap should hold final addresses only.', 'Replace the entry with the redirect target.'),
  R('sitemap_url_blocked', 'warning', 'crawlability', 'Sitemap lists a URL that robots.txt blocks', 'The sitemap invites crawlers to a page that robots.txt turns away.', 'Remove the URL from the sitemap or loosen the robots.txt rule.'),
  R('sitemap_non_canonical', 'notice', 'crawlability', 'Sitemap lists a page that names another URL as canonical', 'Only the canonical version of a page belongs in the sitemap.', 'List the canonical URL instead.'),
  R('indexable_not_in_sitemap', 'notice', 'crawlability', 'Indexable page missing from the sitemap', 'The sitemap is the quickest way to announce pages, and this one was only found by following links.', 'Add the page to sitemap.xml, or regenerate the sitemap from your CMS.'),
  R('sitemap_too_large', 'warning', 'crawlability', 'Sitemap lists more than 50,000 URLs', 'A single sitemap file is limited to 50,000 URLs; anything beyond that may be ignored.', 'Split into several files under a sitemap index.'),
  R('robots_blocks_all', 'error', 'crawlability', 'robots.txt blocks the whole site', 'Disallow: / for all crawlers keeps search engines out completely.', 'Remove the blanket Disallow, usually left over from a staging site.'),
  R('robots_no_sitemap_line', 'notice', 'crawlability', 'robots.txt does not name the sitemap', 'A Sitemap: line is the standard way for every crawler to find your sitemap without guessing.', 'Add a line such as Sitemap: https://example.com/sitemap.xml.'),
  R('robots_blocks_assets', 'warning', 'crawlability', 'robots.txt blocks CSS, JavaScript or theme files', 'Google renders pages like a browser. If it cannot load the styles and scripts, it sees a broken page.', 'Allow the stylesheets, scripts and theme folders in robots.txt.'),
  R('http_not_redirected', 'error', 'https', 'The http:// home page does not redirect to https://', 'Two live versions of the site compete, and visitors on the insecure one get no protection.', 'Add a site-wide 301 from http:// to https://.'),
  R('www_inconsistent', 'warning', 'crawlability', 'www and non-www both serve the site', 'Two addresses with the same content split links and rankings between them.', 'Pick one host and 301 the other to it.'),
  R('deep_page', 'notice', 'linking', 'Page is more than 3 clicks from the home page', 'Pages buried deep get crawled less and receive less link value.', 'Link to it from a higher-level page, a menu or a hub page.'),
  R('soft_404', 'warning', 'crawlability', 'Page looks like a "not found" page but returns 200', 'Search engines may index an error page as real content.', 'Return a real 404 or 410 status, or put real content on the URL.'),
  R('page_blank', 'warning', 'crawlability', 'Page has no visible text', 'An empty page cannot rank. It is often a failed template or a page that depends on scripts.', 'Check the page loads its content, or remove the URL.'),
  R('meta_refresh', 'warning', 'crawlability', 'Page redirects with a meta refresh tag', 'Meta refresh redirects are slower than server redirects and pass less reliably to search engines.', 'Replace it with a server-side 301 redirect.'),
  R('broken_external_link', 'warning', 'linking', 'Link to an outside page that errors', 'Dead outside links make a page look neglected and send visitors to an error.', 'Update the link, point to a working source, or remove it.'),
  R('broken_image', 'error', 'performance', 'Image file does not load', 'A missing picture leaves a hole in the page and wastes the visitor\'s trust.', 'Re-upload the image or correct its address.'),
  R('js_content_hidden', 'warning', 'crawlability', 'Much of the text only appears after JavaScript runs', 'A crawler that does not run scripts, or runs them late, sees a thin page.', 'Render the main text on the server, or make sure the content loads without waiting on scripts.'),
  R('js_links_hidden', 'notice', 'crawlability', 'Internal links only appear after JavaScript runs', 'Links added by scripts may be found late or missed, so pages behind them are crawled less.', 'Put key navigation links in the page HTML.'),

  // ---- on-page ----
  R('title_multiple', 'warning', 'internal_seo', 'More than one title tag', 'Search engines choose between the titles, so you do not control what shows.', 'Keep one title tag. Check the theme and SEO plugins for duplicate output.'),
  R('title_h1_mismatch', 'notice', 'internal_seo', 'Title and H1 share no meaningful words', 'When the two headlines differ completely, the page topic is unclear and the title shown may be rewritten.', 'Make the H1 and the title describe the same topic, with different wording if you like.'),
  R('title_generic', 'warning', 'internal_seo', 'Generic title', 'Titles such as "Home" or "Just another WordPress site" say nothing about the business.', 'Write a title with the service, the place and the name.'),
  R('title_all_caps', 'notice', 'internal_seo', 'Title is written in capital letters', 'All-caps titles read as shouting and are harder to scan.', 'Use normal capitalisation.'),
  R('title_repetition', 'notice', 'internal_seo', 'Title repeats a word three times or more', 'It looks like keyword stuffing and wastes the limited space.', 'Say it once and use the rest of the title for what makes the page different.'),
  R('description_short', 'notice', 'internal_seo', 'Meta description under 70 characters', 'A short description leaves room unused in the result where you could earn the click.', 'Expand to a 70-160 character summary.'),
  R('description_multiple', 'warning', 'internal_seo', 'More than one meta description tag', 'Search engines pick one, and it may not be the one you wrote.', 'Keep one description tag. Check for a theme and an SEO plugin both writing it.'),
  R('description_same_as_title', 'notice', 'internal_seo', 'Meta description repeats the title', 'It adds nothing for the searcher.', 'Use the description for the detail the title has no room for.'),
  R('h1_empty', 'warning', 'internal_seo', 'H1 tag is empty', 'An empty heading gives readers and crawlers nothing, and often comes from an image-only or icon-only heading.', 'Put the page topic in text inside the H1.'),
  R('h1_long', 'notice', 'internal_seo', 'H1 over 70 characters', 'A very long headline dilutes the topic.', 'Shorten to one clear phrase.'),
  R('h1_duplicate', 'notice', 'internal_seo', 'Same H1 on several pages', 'Pages with identical headings look like duplicates.', 'Give each page a heading that fits only that page.'),
  R('heading_skip', 'notice', 'internal_seo', 'Heading levels are skipped', 'Jumping from H1 to H4, say, breaks the outline that screen readers and crawlers use.', 'Step down one level at a time.'),
  R('img_alt_long', 'notice', 'internal_seo', 'Image alt text over 125 characters', 'Long alt text is cut off by screen readers and reads as stuffing.', 'Describe the picture in a short sentence.'),
  R('img_alt_filename', 'notice', 'internal_seo', 'Image alt text is a file name', 'An alt such as IMG_2031.jpg tells nobody what the picture shows.', 'Describe what the picture shows.'),
  R('duplicate_content', 'warning', 'internal_seo', 'Same main text on several pages', 'Exact copies compete with each other and the search engine picks one.', 'Merge the pages, rewrite them, or point the copies at the original with a canonical.'),
  R('near_duplicate_content', 'warning', 'internal_seo', 'Main text nearly identical to another page', 'Pages that differ by a few words (often only the city or service name) are treated as near copies and may be filtered out.', 'Add content that is unique to each page, or consolidate them.'),
  R('low_text_ratio', 'notice', 'internal_seo', 'Very little text compared with the HTML', 'Under 10% text suggests the page is mostly code, which is slow and gives little to rank on.', 'Trim inline scripts and styles, and add readable content.'),
  R('lorem_ipsum', 'warning', 'internal_seo', 'Placeholder "lorem ipsum" text left on the page', 'Dummy text signals an unfinished page to visitors and search engines.', 'Replace it with real copy.'),
  R('url_too_long', 'notice', 'internal_seo', 'URL over 115 characters', 'Long addresses are hard to share and get cut off in results.', 'Shorten the slug.'),
  R('url_underscores', 'notice', 'internal_seo', 'URL uses underscores', 'Search engines read hyphens as word breaks and underscores as joins.', 'Use hyphens, and redirect the old address.'),
  R('url_uppercase', 'notice', 'internal_seo', 'URL contains capital letters', 'Servers treat /Roof and /roof as different pages, which invites duplicates.', 'Use lowercase and redirect the mixed-case address.'),
  R('url_parameters', 'notice', 'internal_seo', 'Crawled URL has a query string', 'Parameter URLs often serve the same content as the clean one.', 'Link to the clean URL and add a canonical to it.'),
  R('og_missing', 'notice', 'internal_seo', 'Open Graph title or image missing', 'Shared links show up bare on social networks and in messages.', 'Add og:title and og:image (most SEO plugins do this).'),
  R('twitter_card_missing', 'notice', 'internal_seo', 'Twitter/X card tag missing', 'Links shared on X may show without a preview.', 'Add twitter:card (summary_large_image is common).'),
  R('favicon_missing', 'notice', 'internal_seo', 'No favicon declared', 'Browsers and search results show a blank icon.', 'Add a favicon link in the head.'),
  R('charset_missing', 'notice', 'internal_seo', 'Character encoding not declared in the HTML', 'Without it, accents and symbols can display wrongly.', 'Add <meta charset="utf-8"> near the top of the head.'),
  R('doctype_missing', 'warning', 'internal_seo', 'No HTML5 doctype', 'Browsers drop into a legacy "quirks" mode that can break the layout.', 'Start the document with <!DOCTYPE html>.'),

  // ---- performance and mobile ----
  R('img_dimensions_missing', 'notice', 'performance', 'Images without width and height', 'The browser cannot reserve space, so the page jumps as pictures load (layout shift).', 'Set width and height attributes on every image.'),
  R('img_legacy_format', 'notice', 'performance', 'Images in JPEG, PNG or GIF only', 'WebP and AVIF are usually much smaller for the same quality.', 'Serve WebP or AVIF, with a fallback if needed.'),
  R('img_not_lazy', 'notice', 'performance', 'Below-the-fold images load immediately', 'Every picture competes for bandwidth with the content people see first.', 'Add loading="lazy" to images that start off screen.'),
  R('img_large_file', 'warning', 'performance', 'Image over 200 KB', 'Heavy pictures are the most common reason a page is slow on a phone.', 'Resize to the displayed size and compress; convert to WebP.'),
  R('render_blocking_scripts', 'notice', 'performance', 'Three or more scripts block rendering in the head', 'The browser stops drawing the page until each one downloads.', 'Add defer or async, or move them to the end of the body.'),
  R('many_stylesheets', 'notice', 'performance', 'More than 10 stylesheets', 'Each file is another request before the page can render.', 'Combine or remove unused styles.'),
  R('dom_too_large', 'warning', 'performance', 'Page has more than 1,500 elements', 'A big document is slow to build and to restyle, especially on phones.', 'Simplify page builder layouts and remove hidden or repeated blocks.'),
  R('slow_load', 'warning', 'performance', 'HTML takes over 3 seconds to download', 'The whole document arrives late, so everything else waits.', 'Add page caching, trim the page and check the host.'),
  R('html_large', 'notice', 'performance', 'HTML over 1 MB', 'A big document takes longer to fetch and parse.', 'Move inline data out of the page and paginate long lists.'),
  R('viewport_not_responsive', 'warning', 'performance', 'Viewport blocks zooming', 'user-scalable=no or maximum-scale=1 stops people from enlarging text, which hurts accessibility.', 'Use width=device-width, initial-scale=1 only.'),
  R('insecure_form', 'error', 'https', 'Form submits to an http:// address', 'What visitors type is sent unencrypted, and browsers warn before sending.', 'Point the form action at an https address.'),

  // ---- linking ----
  R('internal_nofollow', 'notice', 'linking', 'Internal link set to nofollow', 'The page withholds its own link value from another page on the same site.', 'Remove rel="nofollow" from links to your own pages, unless the target should not rank.'),
  R('dead_end_page', 'notice', 'linking', 'Page has no internal links out', 'Visitors and crawlers hit a wall with nowhere to go next.', 'Link to related pages, a service page or the contact page.'),
  R('too_many_links', 'notice', 'linking', 'More than 300 internal links on one page', 'Each link gets a smaller share, and the page is harder to use.', 'Cut repeated menu or footer links.'),
  R('empty_anchor', 'notice', 'linking', 'Links with no text', 'Search engines and screen readers cannot tell where they go.', 'Add visible text, an image alt or an aria-label.'),
  R('generic_anchor', 'notice', 'linking', 'Links that say "click here" or "read more"', 'The anchor is a clue to the target\'s topic, and these waste it.', 'Use words that describe the destination.'),
  R('link_to_noindex', 'notice', 'linking', 'Internal link to a noindex page', 'Link value goes to a page that is kept out of search.', 'Link to an indexable page, or remove the link.'),
  R('unsafe_blank_links', 'notice', 'linking', 'External links open a new tab without noopener', 'The opened page can gain limited control over yours in older browsers.', 'Add rel="noopener" (or noreferrer) to target="_blank" links.'),

  // ---- international ----
  R('hreflang_missing_self', 'warning', 'international', 'hreflang set without a self-reference', 'Each language page should list itself alongside its alternates, or the group may be ignored.', 'Add the page\'s own address to its hreflang list.'),
  R('hreflang_to_error', 'warning', 'international', 'hreflang points at an error page', 'The alternate does not load, so the pair is broken.', 'Fix or remove the alternate.'),
  R('hreflang_to_noindex', 'warning', 'international', 'hreflang points at a noindex page', 'Alternates must be indexable to be used.', 'Remove noindex from the alternate, or drop it from the list.'),
  R('hreflang_no_xdefault', 'notice', 'international', 'No x-default in hreflang', 'x-default tells search engines which version to show people outside your listed languages.', 'Add an x-default alternate.'),

  // ---- markup ----
  R('schema_required_missing', 'warning', 'markup', 'Structured data is missing a required field', 'Google skips rich results for markup that lacks the fields it requires.', 'Add the missing fields named in the detail.'),
  R('schema_recommended_missing', 'notice', 'markup', 'Structured data is missing recommended fields', 'Optional fields make the rich result more complete and useful.', 'Fill in the fields listed in the detail where you have the information.'),
  R('jsonld_no_context', 'warning', 'markup', 'JSON-LD block without @context', 'Without "@context": "https://schema.org" the block is not read as schema.org markup.', 'Add the @context line to the block.'),
  R('schema_organization_missing', 'notice', 'markup', 'No Organization or LocalBusiness markup on the home page', 'This is how a business tells Google its name, address and phone in a form machines read directly.', 'Add LocalBusiness (or a more specific type such as RoofingContractor) markup with name, address and telephone.'),
];

export const EXTRA_RULE_THEME = Object.fromEntries(EXTRA_RULES.map((r) => [r.id, r.theme]));

// ---- helpers ----
const strip = (u) => String(u || '').replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase();
const loose = (u) => strip(u).replace(/^https?:\/\/(www\.)?/, '');
const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; } };
const STOP = new Set('the and for with from that this your you our are was were has have not but all any can how why what who best near top more about into over under'.split(' '));
const words = (s) => (String(s || '').toLowerCase().match(/[a-z0-9À-ɏ]{4,}/g) || []).filter((w) => !STOP.has(w));

const LB = 'LocalBusiness RoofingContractor HomeAndConstructionBusiness GeneralContractor RealEstateAgent Electrician Plumber HVACBusiness HousePainter Locksmith MovingCompany Store Restaurant AutoRepair AutoDealer FinancialService InsuranceAgency LegalService Attorney Dentist Physician MedicalBusiness ProfessionalService AccountingService BeautySalon DaySpa ChildCare LodgingBusiness Hotel FoodEstablishment CafeOrCoffeeShop Bakery BarOrPub GymHealthClub SelfStorage HealthAndBeautyBusiness'.split(' ');
const ORG_LIKE = new Set(['Organization', 'Corporation', 'NGO', 'Person', ...LB]);

// type -> { req: [field or 'a|b' any-of], rec: [...] }
// From memory of Google's structured-data documentation (not re-fetched when written; see file header).
const SCHEMA_RULES = {
  Product: { req: ['name', 'offers|review|aggregateRating'], rec: ['image', 'description', 'brand'] },
  Offer: { req: ['price|priceSpecification'], rec: ['priceCurrency', 'availability'] },
  AggregateRating: { req: ['ratingValue', 'reviewCount|ratingCount'], rec: [] },
  Review: { req: ['reviewRating', 'author'], rec: ['datePublished'] },
  FAQPage: { req: ['mainEntity'], rec: [] },
  Question: { req: ['name', 'acceptedAnswer'], rec: [] },
  Answer: { req: ['text'], rec: [] },
  BreadcrumbList: { req: ['itemListElement'], rec: [] },
  ListItem: { req: ['position'], rec: [] },
  Event: { req: ['name', 'startDate', 'location'], rec: ['endDate', 'description', 'image'] },
  JobPosting: { req: ['title', 'description', 'datePosted', 'hiringOrganization', 'jobLocation'], rec: ['validThrough', 'baseSalary'] },
  Recipe: { req: ['name', 'image'], rec: ['author', 'recipeIngredient', 'recipeInstructions'] },
  VideoObject: { req: ['name', 'thumbnailUrl', 'uploadDate'], rec: ['description', 'contentUrl|embedUrl'] },
  HowTo: { req: ['name', 'step'], rec: ['image', 'totalTime'] },
  Article: { req: ['headline'], rec: ['author', 'datePublished', 'dateModified', 'image'] },
  NewsArticle: { req: ['headline'], rec: ['author', 'datePublished', 'dateModified', 'image'] },
  BlogPosting: { req: ['headline'], rec: ['author', 'datePublished', 'dateModified', 'image'] },
  Organization: { req: ['name'], rec: ['url', 'logo', 'sameAs'] },
};
for (const t of LB) SCHEMA_RULES[t] = { req: ['name', 'address'], rec: ['telephone', 'openingHoursSpecification|openingHours', 'geo', 'image', 'url', 'priceRange'] };

const has = (keys, spec) => spec.split('|').some((k) => keys.includes(k));

export function schemaProblems(nodes) {
  const req = []; const rec = [];
  for (const n of nodes || []) {
    for (const t of n.t) {
      const rule = SCHEMA_RULES[t];
      if (!rule) continue;
      const miss = rule.req.filter((f) => !has(n.keys, f));
      const soft = rule.rec.filter((f) => !has(n.keys, f));
      if (miss.length) req.push(`${t}: ${miss.join(', ')}`);
      if (soft.length) rec.push(`${t}: ${soft.join(', ')}`);
    }
  }
  return { req: [...new Set(req)], rec: [...new Set(rec)] };
}

// Click depth from the home page over internal links that are followed.
export function clickDepths(pages, links, home) {
  const key = (u) => strip(u).replace(/^https?:\/\/(www\.)?/, '');
  const adj = new Map();
  for (const l of links) {
    if (!l.internal || l.nofollow) continue;
    const a = key(l.from_url);
    if (!adj.has(a)) adj.set(a, []);
    adj.get(a).push(key(l.to_url));
  }
  const depth = new Map();
  const start = key(home || pages[0]?.url || '');
  if (!start) return depth;
  depth.set(start, 0);
  const queue = [start];
  while (queue.length) {
    const cur = queue.shift();
    for (const nxt of adj.get(cur) || []) if (!depth.has(nxt)) { depth.set(nxt, depth.get(cur) + 1); queue.push(nxt); }
  }
  return depth;
}

const MAX_PER_RULE_PAIRS = 300;

/**
 * evaluateExtra({ pages, links, summary, external })
 *   external: [{ url, kind: 'link'|'image', status, error, bytes }] from crawl_external_checks (may be empty).
 * Returns [{ ruleId, url, detail }]; rules.js stamps the severity.
 */
export function evaluateExtra({ pages = [], links = [], summary = {}, external = [] } = {}) {
  const out = [];
  const add = (ruleId, url, detail = null) => out.push({ ruleId, url, detail: detail == null ? null : String(detail).slice(0, 500) });
  const home = summary.home || pages[0]?.url || '';
  const byKey = new Map();
  for (const p of pages) { byKey.set(strip(p.url), p); if (p.finalUrl) byKey.set(strip(p.finalUrl), p); }
  const lookup = (u) => byKey.get(strip(u)) || byKey.get(strip(u) + '/') || null;
  const is2xx = (p) => p.status >= 200 && p.status < 300 && !p.error;
  const okHtml = pages.filter((p) => is2xx(p) && !p.tooLarge);
  const isHomeUrl = (u) => strip(u) === strip(home);

  // ----- redirects -----
  for (const p of pages) {
    const chain = p.redirectChain || [];
    if (chain.length >= 4) add('redirect_many_hops', p.url, `${chain.length} hops -> ${p.finalUrl}`);
    if (chain.length && [302, 303, 307].includes(Number(chain[0].status)) && is2xx(p)) add('redirect_temporary', p.url, `HTTP ${chain[0].status} -> ${chain[0].to || p.finalUrl}`);
    if (chain.length && is2xx(p) && p.noindex) add('redirect_to_noindex', p.url, `-> ${p.finalUrl}`);
  }

  // ----- per-page checks (need extra) -----
  const depths = clickDepths(pages, links, home);
  const h1Seen = new Map();
  const titleLoose = (p) => String(p.title || '');
  for (const p of okHtml) {
    const e = p.extra;
    if (!e) continue;
    const self = strip(p.finalUrl || p.url);

    // canonical
    if (e.canonicalCount > 1 || (e.canonicalHeader && p.canonical && strip(e.canonicalHeader) !== strip(p.canonical))) {
      add('canonical_conflict', p.url, e.canonicalCount > 1 ? `${e.canonicalCount} canonical tags` : `tag ${p.canonical} vs header ${e.canonicalHeader}`);
    }
    if (p.canonical && strip(p.canonical) !== self) {
      const target = lookup(p.canonical);
      if (hostOf(p.canonical) !== hostOf(p.finalUrl || p.url)) add('canonical_offsite', p.url, `-> ${p.canonical}`);
      if (String(p.finalUrl || p.url).startsWith('https://') && p.canonical.startsWith('http://')) add('canonical_http_on_https', p.url, `-> ${p.canonical}`);
      if (target) {
        if (target.error || target.status >= 400) add('canonical_to_error', p.url, `-> ${p.canonical} (${target.error ? 'unreachable' : 'HTTP ' + target.status})`);
        else {
          if (target.redirectChain?.length && strip(target.url) === strip(p.canonical)) add('canonical_to_redirect', p.url, `-> ${p.canonical} redirects to ${target.finalUrl}`);
          if (target.noindex) add('canonical_to_noindex', p.url, `-> ${p.canonical}`);
          if (target.canonical && strip(target.canonical) !== strip(target.finalUrl || target.url) && strip(target.canonical) !== strip(p.canonical)) add('canonical_chain', p.url, `${p.canonical} -> ${target.canonical}`);
        }
      }
    }

    // robots directives
    if (e.noindexHeader) add('xrobots_noindex', p.url, e.xRobots);
    if (e.metaNofollow) add('nofollow_page', p.url);
    if (e.snippetBlocked) add('snippet_blocked', p.url);
    if (e.metaRefresh) add('meta_refresh', p.url);

    // titles, descriptions, headings
    if (e.titleCount > 1) add('title_multiple', p.url, `${e.titleCount} title tags`);
    if (p.title) {
      const t = titleLoose(p);
      if (/^(home|home page|homepage|untitled|untitled document|new page|welcome|index|page)$/i.test(t.trim()) || /just another wordpress site/i.test(t)) add('title_generic', p.url, `"${t.slice(0, 80)}"`);
      const letters = t.replace(/[^A-Za-z]/g, '');
      if (letters.length >= 8 && letters === letters.toUpperCase()) add('title_all_caps', p.url);
      const cnt = new Map();
      for (const w of words(t)) cnt.set(w, (cnt.get(w) || 0) + 1);
      const rep = [...cnt].find(([, n]) => n >= 3);
      if (rep) add('title_repetition', p.url, `"${rep[0]}" appears ${rep[1]} times`);
      const h1 = e.h1Texts?.[0];
      if (h1) {
        const tw = new Set(words(t));
        const hw = words(h1);
        if (tw.size && hw.length && !hw.some((w) => tw.has(w))) add('title_h1_mismatch', p.url, `title "${t.slice(0, 60)}" vs H1 "${h1.slice(0, 60)}"`);
      }
    }
    if (e.descCount > 1) add('description_multiple', p.url, `${e.descCount} description tags`);
    if (p.metaDescription) {
      if (p.metaDescription.length < 70) add('description_short', p.url, `${p.metaDescription.length} chars`);
      if (p.title && p.metaDescription.trim().toLowerCase() === p.title.trim().toLowerCase()) add('description_same_as_title', p.url);
    }
    if (p.h1Count > 0 && e.h1Texts?.length && e.h1Texts.every((t) => !t)) add('h1_empty', p.url);
    const h1a = e.h1Texts?.[0];
    if (h1a && h1a.length > 70) add('h1_long', p.url, `${h1a.length} chars`);
    if (h1a && !p.noindex) { const k = h1a.toLowerCase(); h1Seen.set(k, (h1Seen.get(k) || []).concat(p.url)); }
    if (e.headingSkips > 0) add('heading_skip', p.url, `${e.headingSkips} skipped level(s)`);

    // images
    if (e.imgLongAlt > 0) add('img_alt_long', p.url, `${e.imgLongAlt} image(s)`);
    if (e.imgAltFile > 0) add('img_alt_filename', p.url, `${e.imgAltFile} image(s)`);
    if (e.imgNoDims > 0) add('img_dimensions_missing', p.url, `${e.imgNoDims} image(s)`);
    if (e.imgLegacy > 0) add('img_legacy_format', p.url, `${e.imgLegacy} image(s)`);
    if (e.imgNotLazy > 0) add('img_not_lazy', p.url, `${e.imgNotLazy} image(s)`);

    // body quality
    if (p.wordCount === 0) add('page_blank', p.url);
    if (e.lorem) add('lorem_ipsum', p.url);
    if (e.textRatio != null && e.textRatio < 0.1 && (e.htmlBytes || 0) > 20000) add('low_text_ratio', p.url, `${Math.round(e.textRatio * 100)}% text`);
    if (p.wordCount < 400 && (/\b(page not found|not found|404|nothing found|no longer available|does not exist|doesn't exist)\b/i.test(p.title || '') || /\b(page not found|404)\b/i.test(e.h1Texts?.[0] || ''))) add('soft_404', p.url, `title "${String(p.title || '').slice(0, 60)}"`);

    // URL shape
    let u; try { u = new URL(p.url); } catch { u = null; }
    if (u) {
      if (p.url.length > 115) add('url_too_long', p.url, `${p.url.length} chars`);
      if (u.pathname.includes('_')) add('url_underscores', p.url);
      if (/[A-Z]/.test(u.pathname)) add('url_uppercase', p.url);
      if (u.search && !isHomeUrl(p.url)) add('url_parameters', p.url, u.search.slice(0, 80));
    }

    // head hygiene
    if (!e.ogTitle || !e.ogImage) add('og_missing', p.url, [!e.ogTitle && 'og:title', !e.ogImage && 'og:image'].filter(Boolean).join(', ') + ' missing');
    if (!e.twitterCard) add('twitter_card_missing', p.url);
    if (!e.favicon && isHomeUrl(p.url)) add('favicon_missing', p.url);
    if (!e.charset && !/charset/i.test(p.contentType || '')) add('charset_missing', p.url);
    if (e.doctype === false) add('doctype_missing', p.url);
    if (e.viewportBad) add('viewport_not_responsive', p.url);
    if (e.insecureForms > 0) add('insecure_form', p.url, `${e.insecureForms} form(s)`);

    // weight and speed
    if (e.renderBlocking >= 3) add('render_blocking_scripts', p.url, `${e.renderBlocking} scripts`);
    if (e.cssCount > 10) add('many_stylesheets', p.url, `${e.cssCount} stylesheets`);
    if (e.domNodes > 1500) add('dom_too_large', p.url, `${e.domNodes} elements`);
    if (p.loadMs != null && p.loadMs > 3000) add('slow_load', p.url, `${p.loadMs} ms`);
    if (p.bytes > 1048576 && p.bytes <= 3 * 1048576) add('html_large', p.url, `${(p.bytes / 1048576).toFixed(1)} MB`);

    // links on the page
    if (e.internalOut === 0) add('dead_end_page', p.url);
    if (e.internalOut > 300) add('too_many_links', p.url, `${e.internalOut} internal links`);
    if (e.emptyAnchors > 0) add('empty_anchor', p.url, `${e.emptyAnchors} link(s)`);
    if (e.genericAnchors > 0) add('generic_anchor', p.url, `${e.genericAnchors} link(s)`);
    if (e.blankNoRel > 0) add('unsafe_blank_links', p.url, `${e.blankNoRel} link(s)`);

    // depth
    const d = depths.get(strip(p.finalUrl || p.url).replace(/^https?:\/\/(www\.)?/, ''));
    if (d != null && d > 3) add('deep_page', p.url, `${d} clicks from the home page`);

    // schema
    const sp = schemaProblems(e.schema);
    if (sp.req.length) add('schema_required_missing', p.url, sp.req.join('; '));
    if (sp.rec.length) add('schema_recommended_missing', p.url, sp.rec.join('; '));
    if (e.schemaNoContext > 0) add('jsonld_no_context', p.url, `${e.schemaNoContext} block(s)`);
    if (isHomeUrl(p.url) && !(e.schema || []).some((n) => n.t.some((t) => ORG_LIKE.has(t)))) add('schema_organization_missing', p.url);

    // hreflang
    const hl = p.hreflang || [];
    if (hl.length) {
      if (!hl.some((h) => h.url && strip(h.url) === self)) add('hreflang_missing_self', p.url);
      if (hl.length >= 2 && !hl.some((h) => String(h.lang).toLowerCase() === 'x-default')) add('hreflang_no_xdefault', p.url);
      for (const h of hl) {
        const t = h.url ? lookup(h.url) : null;
        if (!t) continue;
        if (t.error || t.status >= 400) add('hreflang_to_error', p.url, `${h.lang} -> ${h.url}`);
        else if (t.noindex) add('hreflang_to_noindex', p.url, `${h.lang} -> ${h.url}`);
      }
    }
  }
  for (const [h, urls] of h1Seen) if (urls.length > 1) for (const u of urls) add('h1_duplicate', u, `"${h.slice(0, 60)}" also on ${urls.filter((x) => x !== u).slice(0, 2).join(', ')}`);

  // ----- duplicate and near-duplicate text -----
  const selfCanonical = (p) => !p.canonical || strip(p.canonical) === strip(p.finalUrl || p.url);
  const dupCandidates = okHtml.filter((p) => p.extra?.textHash && !p.noindex && selfCanonical(p) && p.wordCount >= 50);
  const byHash = new Map();
  for (const p of dupCandidates) byHash.set(p.extra.textHash, (byHash.get(p.extra.textHash) || []).concat(p));
  const exact = new Set();
  for (const grp of byHash.values()) if (grp.length > 1) for (const p of grp) { exact.add(p.url); add('duplicate_content', p.url, `same text as ${grp.filter((x) => x !== p).slice(0, 2).map((x) => x.url).join(', ')}`); }
  const near = dupCandidates.filter((p) => p.extra.simhash && p.wordCount >= 200 && !exact.has(p.url));
  const buckets = new Map();
  for (const p of near) for (let b = 0; b < 4; b++) { const k = `${b}:${p.extra.simhash.slice(b * 4, b * 4 + 4)}`; if (!buckets.has(k)) buckets.set(k, []); buckets.get(k).push(p); }
  const nearHit = new Map();
  const seenPair = new Set();
  for (const grp of buckets.values()) {
    if (grp.length < 2 || grp.length > 400) continue;
    for (let i = 0; i < grp.length; i++) for (let j = i + 1; j < grp.length; j++) {
      const a = grp[i]; const b = grp[j];
      const pk = a.url < b.url ? `${a.url}\n${b.url}` : `${b.url}\n${a.url}`;
      if (seenPair.has(pk)) continue;
      seenPair.add(pk);
      if (a.extra.textHash === b.extra.textHash) continue;
      if (hamming(a.extra.simhash, b.extra.simhash) <= 2) {
        if (!nearHit.has(a.url)) nearHit.set(a.url, b.url);
        if (!nearHit.has(b.url)) nearHit.set(b.url, a.url);
      }
    }
  }
  for (const [u, other] of nearHit) add('near_duplicate_content', u, `almost the same text as ${other}`);

  // ----- link graph -----
  let nRedirPair = 0; let nNoindexPair = 0;
  const seenPairs = new Set();
  const nofollowBy = new Map();
  for (const l of links) {
    if (!l.internal) continue;
    if (l.nofollow) { const a = nofollowBy.get(l.from_url) || { n: 0, first: l.to_url }; a.n++; nofollowBy.set(l.from_url, a); }
    const t = lookup(l.to_url);
    if (!t) continue;
    const pk = `${l.from_url}\n${l.to_url}`;
    if (seenPairs.has(pk)) continue;
    seenPairs.add(pk);
    if (t.redirectChain?.length && is2xx(t) && strip(t.url) === strip(l.to_url) && strip(t.finalUrl) !== strip(l.to_url) && nRedirPair < MAX_PER_RULE_PAIRS) { nRedirPair++; add('internal_link_redirect', l.from_url, `-> ${l.to_url} (goes to ${t.finalUrl})`); }
    if (is2xx(t) && t.noindex && nNoindexPair < MAX_PER_RULE_PAIRS) { nNoindexPair++; add('link_to_noindex', l.from_url, `-> ${l.to_url}`); }
  }
  for (const [from, v] of nofollowBy) add('internal_nofollow', from, `${v.n} link(s), e.g. to ${v.first}`);

  // ----- sitemap and robots -----
  const smList = summary.sitemapList || [];
  if (smList.length) {
    const inSm = new Set(smList.map(loose));
    for (const u of smList.slice(0, 5000)) {
      const p = lookup(u);
      if (!p) continue;
      if (p.error || p.status >= 400) add('sitemap_url_error', u, p.error ? 'unreachable' : `HTTP ${p.status}`);
      else if (p.redirectChain?.length && strip(p.url) === strip(u)) add('sitemap_url_redirect', u, `-> ${p.finalUrl}`);
      else if (p.noindex) add('noindex_in_sitemap', u);
      else if (p.canonical && strip(p.canonical) !== strip(p.finalUrl || p.url)) add('sitemap_non_canonical', u, `canonical is ${p.canonical}`);
    }
    if (!summary.crawlCapped) {
      let n = 0;
      for (const p of okHtml) {
        if (n >= 200) break;
        if (p.noindex || !selfCanonical(p)) continue;
        if (!inSm.has(loose(p.finalUrl || p.url)) && !inSm.has(loose(p.url))) { add('indexable_not_in_sitemap', p.url); n++; }
      }
    }
  }
  if ((summary.sitemapUrls || 0) > 50000) add('sitemap_too_large', home || 'site', `${summary.sitemapUrls} URLs`);
  for (const u of summary.sitemapBlocked || []) add('sitemap_url_blocked', u);
  const star = summary.robotsStar;
  if (star) {
    if (star.disallow.includes('/') && !star.allow.includes('/')) add('robots_blocks_all', home || 'site', 'Disallow: / for all crawlers');
    const asset = star.disallow.find((d) => /\.(css|js)\b/i.test(d) || /^\/wp-includes\/?$/i.test(d) || /^\/wp-content\/?$/i.test(d) || /^\/wp-content\/(themes|plugins)/i.test(d));
    if (asset) add('robots_blocks_assets', home || 'site', `Disallow: ${asset}`);
  }
  if (summary.robotsTxt === 'present' && Array.isArray(summary.robotsSitemaps) && !summary.robotsSitemaps.length) add('robots_no_sitemap_line', home || 'site');

  // ----- host probes -----
  const hh = summary.httpHome;
  if (hh && String(home).startsWith('https://') && hh.status >= 200 && hh.status < 300 && String(hh.finalUrl || '').startsWith('http://')) add('http_not_redirected', home, `http:// version answers ${hh.status} without redirecting`);
  const ah = summary.altHost;
  if (ah && ah.status >= 200 && ah.status < 300 && ah.finalUrl && hostOf(ah.finalUrl) === hostOf(home) && new URL(ah.finalUrl).hostname.toLowerCase() === new URL(ah.url).hostname.toLowerCase()) add('www_inconsistent', home, `${new URL(ah.url).hostname} serves the site without redirecting`);

  // ----- external links and image probes (crawl_external_checks) -----
  if (external.length) {
    const linkPages = new Map();
    for (const l of links) if (!l.internal) { if (!linkPages.has(l.to_url)) linkPages.set(l.to_url, []); const arr = linkPages.get(l.to_url); if (arr.length < 3 && !arr.includes(l.from_url)) arr.push(l.from_url); }
    const imgPages = new Map();
    for (const p of okHtml) for (const s of p.extra?.imgSrcs || []) { if (!imgPages.has(s)) imgPages.set(s, []); const arr = imgPages.get(s); if (arr.length < 3) arr.push(p.url); }
    for (const c of external) {
      const bad = c.error ? (!c.error.startsWith('blocked') && /dns|ENOTFOUND|ECONNREFUSED|certificate|CERT_/i.test(c.error)) : c.status >= 400 && c.status !== 429 && c.status !== 999 && c.status !== 403 && c.status !== 401;
      if (c.kind === 'link' && bad) for (const from of linkPages.get(c.url) || [c.url]) add('broken_external_link', from, `-> ${c.url} (${c.error ? c.error.slice(0, 60) : 'HTTP ' + c.status})`);
      if (c.kind === 'image') {
        const bads = c.error ? (!c.error.startsWith('blocked') && /dns|ENOTFOUND|ECONNREFUSED/i.test(c.error)) : c.status >= 400; // a guard refusal or a timeout is not proof the file is gone
        if (bads) for (const from of imgPages.get(c.url) || [c.url]) add('broken_image', from, `${c.url} (${c.error ? c.error.slice(0, 60) : 'HTTP ' + c.status})`);
        else if (c.bytes != null && c.bytes > 204800) for (const from of imgPages.get(c.url) || [c.url]) add('img_large_file', from, `${c.url} is ${Math.round(c.bytes / 1024)} KB`);
      }
    }
  }
  return out;
}
