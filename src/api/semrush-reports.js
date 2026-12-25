// Semrush report names as aliases onto RankHub tools (api-parity batch 2, 2026-10-02). Pure data: src/api/reports.js
// registers these into the "semrush" catalog. An agent that knows Semrush's vocabulary (domain_ranks, domain_organic,
// phrase_this, backlinks_refdomains, ...) gets the matching RankHub data, with the Semrush column codes mapped onto our
// table columns where our data has them. Rows our data cannot honestly produce are status 'not_available' and
// return 422 with no data. The full map, with sources and costs, is docs/api-parity/semrush-map.tsv.

import { shoppingError } from '../tools/shopping-observations.js';
import { adHistoryError } from '../tools/ad-history-filters.js';
import { marketDomain } from '../seo/market-evidence.js';

// Semrush `database` -> DataForSEO location code. Anything else: pass `location` (a DataForSEO location code).
export const DATABASES = { us: 2840, uk: 2826, ca: 2124, au: 2036, ie: 2372, nz: 2554, mx: 2484, es: 2724 };

// Semrush export_columns codes -> { name, match } (match: regex on our column key, then label).
const C = (name, match) => ({ name, match });
const COL = {
  Ph: C('Keyword', /^keyword$/i), Po: C('Position', /^(position|pos)$/i), Pp: C('Previous Position', /^(previous|prev)/i),
  Pd: C('Position Difference', /^(delta|Δ|change)$/i), Nq: C('Search Volume', /^volume$/i), Cp: C('CPC', /^cpc$/i),
  Ur: C('Url', /^(url|page)$/i), Tr: C('Traffic (%)', /^trafficPct$|^traffic %$/i), Tg: C('Traffic', /^(traffic|etv)$/i),
  Tc: C('Traffic Cost', /^trafficCost$|^traffic cost$/i), Co: C('Competition', /^(competition|density)/i),
  Kd: C('Keyword Difficulty Index', /^kd$|difficulty/i), Fp: C('SERP Features', /^featureList$|serp features/i),
  In: C('Intents', /^intent$/i), Td: C('Trends', /^trend/i), Nr: C('Number of Results', /results/i),
  Dn: C('Domain', /^(domain|target)$/i), Np: C('Common Keywords', /^(shared|common)/i), Cr: C('Competition Level', /^comLevel$|com\. level/i),
  Or: C('Organic Keywords', /^keywords$|organic keywords/i), Ot: C('Organic Traffic', /^traffic$|organic traffic|est\. traffic/i),
  Oc: C('Organic Cost', /^cost$|traffic cost/i), Ad: C('Adwords Keywords', /^paidKeywords$|paid keywords/i),
  Mo: C('Month', /^month$/i), Pc: C('Number of Keywords', /^(count|keywords)$/i),
  source_url: C('source_url', /^urlFrom$|source page/i), target_url: C('target_url', /^urlTo$|^target$/i), anchor: C('anchor', /^anchor/i),
  nofollow: C('nofollow', /^dofollow$|^follow$|nofollow/i), first_seen: C('first_seen', /^firstSeen$|first seen/i), last_seen: C('last_seen', /^lastSeen$|last seen/i),
  page_ascore: C('page_ascore', /^pageRank$|page as/i), domain_ascore: C('domain_ascore', /^authority$/i),
  domain: C('domain', /^domain$/i), backlinks_num: C('backlinks_num', /^backlinks$/i), domains_num: C('domains_num', /^domains$|ref\. domains/i),
  ascore: C('ascore', /authority/i), total: C('total', /^backlinks$/i),
};
const cols = (codes) => Object.fromEntries(codes.split(' ').map((c) => [c, COL[c]]));

const ORGANIC = cols('Ph Po Pd Nq Cp Ur Tr Tg Tc Kd Fp In');
const COMPETITORS = cols('Dn Cr Np Or Ot');
const PAGES = cols('Ur Pc Tg');
const SCOPED = cols('Ph Po Pd Nq Kd Tg Cp Ur'); // r13-seo: Subfolder / URL organic report columns
const KEYWORDS = cols('Ph Nq Cp Kd In Co');
const BACKLINKS = cols('source_url target_url anchor nofollow first_seen last_seen page_ascore domain_ascore');
const REFDOMAINS = cols('domain domain_ascore backlinks_num first_seen');
const ANCHORS = cols('anchor domains_num backlinks_num first_seen last_seen');
const HISTORY = cols('Mo Or Ot Ad');
const SERP = cols('Dn Ur Po');

// KPI-based reports (one row from the view's kpis[] by label): { Code: [name, regex on kpi label] }.
const K = (o) => Object.fromEntries(Object.entries(o).map(([k, [name, match]]) => [k, { name, match }]));
const DOMAIN_KPIS = K({ Rk: ['Rank', /authority/i], Or: ['Organic Keywords', /^organic keywords$/i], Ot: ['Organic Traffic', /organic traffic/i], Oc: ['Organic Cost', /traffic cost/i], Ad: ['Adwords Keywords', /paid keywords/i] });
const PHRASE_KPIS = K({ Nq: ['Search Volume', /^volume$/i], Kd: ['Keyword Difficulty Index', /kd/i], Cp: ['CPC', /^cpc$/i], Co: ['Competition', /density/i], In: ['Intents', /^intent$/i], Td: ['Trends', /^trend$/i] });
const BACKLINK_KPIS = K({ ascore: ['ascore', /authority/i], total: ['total', /^backlinks$/i], domains_num: ['domains_num', /referring domains|ref\. domains/i] });

const db = { database: { type: 'string', description: 'Semrush database (us, uk, ca, au, ie, nz, mx, es). Default us. Or pass location (a DataForSEO location code).' } };
const DOMAIN_P = { domain: { type: 'string', description: 'Target domain (Semrush: domain).' }, ...db };
const AD_HISTORY_INPUT = {
  project: {type:'integer',minimum:1,description:'Project containing the saved ad checks.'},
  phrase: {type:'string',minLength:1,maxLength:255,description:'Exact keyword, ignoring case.'},
  database: {type:'string',enum:Object.keys(DATABASES),description:'Optional country code. Omit both database and location to include all saved checks.'},
  location: {type:'integer',minimum:1,description:'Exact DataForSEO location code. Use instead of database.'},
  from: {type:'string',format:'date',description:'First saved date in UTC, inclusive.'},
  to: {type:'string',format:'date',description:'Last saved date in UTC, inclusive.'},
  before_id: {type:'integer',minimum:1,description:'Use result.extra.before_id to retrieve the previous page of saved runs.'},
};
function validateAdHistory(p) {
  if (Object.keys(p).some(key=>!Object.hasOwn(AD_HISTORY_INPUT,key))) return 'Only the listed keyword history filters are supported.';
  if (!Number.isSafeInteger(p.project) || p.project <= 0) return 'Choose the project that collected these checks.';
  if (typeof p.phrase !== 'string' || !p.phrase.trim()) return 'Enter the exact phrase to review.';
  if ('database' in p && ('location' in p || typeof p.database !== 'string' || !Object.hasOwn(DATABASES,p.database)))
    return 'Choose one supported database or a location code.';
  for (const key of ['location','before_id']) if (key in p && !Number.isSafeInteger(p[key])) return 'Supply a positive numeric '+key+'.';
  for (const key of ['from','to']) if (key in p && !p[key]) return 'Use a valid date or omit the filter.';
  return adHistoryError({...p,keyword:p.phrase});
}

const PHRASE_P = { phrase: { type: 'string', description: 'Keyword (Semrush: phrase).' }, ...db };
const TARGET_P = { target: { type: 'string', description: 'Domain (Semrush: target).' }, target_type: { type: 'string', description: 'root_domain | domain | url (we analyse the domain).' } };
const CATEGORY_PROFILE_INPUT = {
  target: { type: 'string', minLength: 4, maxLength: 196, description: 'Public domain only, such as example.com. Case, leading www. and a trailing dot are ignored.' },
  target_type: { type: 'string', enum: ['root_domain', 'domain'], description: 'Both match the exact normalized repository target. No URL or subdomain rollup.' },
};
function categoryTarget(value) {
  if (typeof value !== 'string' || value.length > CATEGORY_PROFILE_INPUT.target.maxLength) return '';
  return marketDomain(value.trim());
}
function validateCategoryProfile(p) {
  if (Object.keys(p).some(key => !Object.hasOwn(CATEGORY_PROFILE_INPUT, key))) return 'Only target and target_type are supported for this profile.';
  if (!categoryTarget(p.target)) return 'Enter a public domain such as example.com, without a protocol, port or path.';
  if ('target_type' in p && !CATEGORY_PROFILE_INPUT.target_type.enum.includes(p.target_type)) return 'Choose root_domain or domain.';
}

const URL_P = { url: { type: 'string', description: 'Page URL.' }, ...db };
// ---- r13-seo ----
const SUBFOLDER_P = { subfolder: { type: 'string', description: 'Folder, e.g. example.com/blog/ or /blog/ (Semrush: subfolder).' }, domain: { type: 'string', description: 'Domain, when subfolder is a bare path. Default: the project domain.' }, ...db };
// ---- end r13-seo ----

// [name, toolkit, rankhub tool, tab|null, status, params, columns, extra]
const R = (name, toolkit, tool, tab, status, params, columns, extra = {}) => ({ name, toolkit, tool, tab: tab || undefined, status, params, columns, ...extra });
const NA = (name, toolkit, reason, closest) => ({ name, toolkit, status: 'not_available', reason, closest });

const SHOP_INPUT={
  project:AD_HISTORY_INPUT.project,
  domain:{type:'string',minLength:3,maxLength:254,description:'Merchant hostname without a URL path. Includes subdomains.'},
  database:AD_HISTORY_INPUT.database,
  location:{type:'integer',minimum:1,maximum:2147483647,description:'Saved country code instead of database. Excludes unknown locations.'},
  before_id:{type:'integer',minimum:1,description:'Use result.extra.before_id for the preceding page of eight completed jobs.'},
};
function validateShopping(p){
  if(Object.keys(p).some(key=>!Object.hasOwn(SHOP_INPUT,key)))return 'Only saved Shopping filters are supported.';
  if(!Number.isSafeInteger(p.project)||p.project<1)return 'Choose the project where the Shopping checks were saved.';
  if('database' in p&&('location' in p||typeof p.database!=='string'||!Object.hasOwn(DATABASES,p.database)))
    return 'Choose one supported database or a location code.';
  for(const key of ['location','before_id'])if(key in p&&!Number.isSafeInteger(p[key]))return 'Provide a positive numeric '+key+'.';
  return shoppingError(p);
}
const listingFields={Tt:C('Title',/^title$/),Pr:C('Product Price',/^price$/),Ur:COL.Ur,Ts:C('Timestamp',/^timestamp$/),
  currency:C('Currency',/^currency$/),location:C('Location',/^location$/)};
function shoppingReport(name,section,description,columns){
  const tab='observed-'+section;
  return R(name,'shopping_research','ads/pla-research',tab,'partial',SHOP_INPUT,columns,{
    description,readOnly:true,standaloneParams:true,required:['project','domain'],validate:validateShopping,
    fixed:{tab},table:new RegExp('^Observed Shopping '+section+'$'),
    reason:'Paid Shopping placements seen in saved keyword checks only. Counts apply to one page. No market-wide positions, traffic, volume or spend estimates.',
    cost:{class:'free',estimate_usd:0,per:'free',endpoints:[],note:'Saved project data only.',quote:'No external requests.'},
    output:{tables:['Observed Shopping '+section,'Shopping check coverage'],
      note:'Each page covers up to eight saved jobs. Dates reflect when results were saved. Repeated task IDs count once per page. Do not add counts across pages. Unknown locations are excluded when filtering.'},
  });
}

export const SEMRUSH_TOOLKITS = {
  domain_overview: 'Domain-level counters (Semrush Rank, keywords, traffic, cost) and their history.',
  organic_research: 'The keywords and pages a domain, subdomain or URL ranks for in organic search.',
  keyword_research: 'Keyword volume, CPC, difficulty, SERP results, related keywords, broad match and questions.',
  backlinks_research: 'One domain\'s link profile: backlinks, referring domains, anchors, pages, history.',
  competitors_research: 'Organic and paid competitors, keyword overlap, backlink comparison.',
  paid_search_research: 'Keywords that trigger a domain\'s Google Ads, ad copies and paid history.',
  shopping_research: 'Google Shopping (PLA) keywords and listings by domain.',
  traffic_overview: 'Traffic volume and channels (Semrush Trends).',
  audience_research: 'Audience demographics, interests and overlap (Semrush Trends).',
  position_tracking: 'Tracked keyword positions, visibility and landing pages for a project.',
  site_audit: 'Technical SEO crawl of a project: issues, health score, snapshots.',
  local: 'Map Rank Tracker grids and Google reviews.',
};

export const SEMRUSH_REPORTS = [
  // domain_overview
  R('domain_ranks', 'domain_overview', 'seo/domain-overview', null, 'available', DOMAIN_P, null, { kpis: DOMAIN_KPIS, description: 'Domain counters: authority, organic keywords, traffic, cost, paid keywords.' }),
  R('domain_rank', 'domain_overview', 'seo/domain-overview', null, 'available', DOMAIN_P, null, { kpis: DOMAIN_KPIS, description: 'Domain counters for one database.' }),
  R('domain_rank_history', 'domain_overview', 'seo/domain-overview', 'growth', 'available', DOMAIN_P, HISTORY, { table: /growth|month/i, description: 'Monthly organic/paid history.' }),
  R('rank_difference', 'domain_overview', 'seo/domain-overview', 'growth', 'partial', DOMAIN_P, HISTORY, { table: /growth|month/i, reason: 'Month-over-month deltas for one domain; Semrush lists the biggest movers across its whole database.' }),
  R('rank', 'domain_overview', 'traffic/trending-websites', null, 'partial', DOMAIN_P, COMPETITORS, { reason: 'No Semrush Rank top list; trending websites in the domain\'s niche instead.' }),
  R('subdomain_rank', 'domain_overview', 'seo/domain-overview', null, 'partial', DOMAIN_P, null, { kpis: DOMAIN_KPIS, reason: 'Pass the subdomain as domain.' }),
  R('subdomain_ranks', 'domain_overview', 'seo/domain-overview', null, 'partial', DOMAIN_P, null, { kpis: DOMAIN_KPIS, reason: 'Pass the subdomain as domain.' }),
  R('subdomain_rank_history', 'domain_overview', 'seo/domain-overview', 'growth', 'partial', DOMAIN_P, HISTORY, { table: /growth|month/i, reason: 'Pass the subdomain as domain.' }),
  R('subfolder_rank', 'domain_overview', 'traffic/subfolders-subdomains', null, 'partial', DOMAIN_P, PAGES, { reason: 'Subfolder rows of the domain, not a per-subfolder counter set.' }),
  R('url_rank', 'domain_overview', 'traffic/top-pages', null, 'partial', DOMAIN_P, PAGES, { reason: 'Find the URL in the domain\'s top pages.' }),
  // organic_research
  R('domain_organic', 'organic_research', 'seo/organic-rankings', 'positions', 'available', DOMAIN_P, ORGANIC, { description: 'Keywords a domain ranks for: position, volume, CPC, URL, traffic.' }),
  R('domain_organic_unique', 'organic_research', 'seo/top-pages', null, 'available', DOMAIN_P, PAGES, { description: 'Pages of a domain that earn organic traffic.' }),
  R('domain_organic_subdomains', 'organic_research', 'seo/organic-rankings', 'subdomains', 'available', DOMAIN_P, cols('Dn Or Ot'), { description: 'Subdomains of a domain with their organic footprint.' }),
  R('subdomain_organic', 'organic_research', 'seo/organic-rankings', 'positions', 'available', DOMAIN_P, ORGANIC, { description: 'Pass the subdomain as domain.' }),
  R('subdomain_organic_unique', 'organic_research', 'seo/top-pages', null, 'available', DOMAIN_P, PAGES),
  // r13-seo (API backlog #9): served by the Subfolder / URL organic report (Labs ranked_keywords, relative_url filter).
  R('subfolder_organic', 'organic_research', 'seo/organic-rankings', null, 'available', SUBFOLDER_P, SCOPED, { table: /^organic positions in folder/i, description: 'Keywords whose ranking URL sits in one folder of the domain (server-side relative_url filter). Paid on run=true: one Labs call, cached 7 days.' }),
  R('url_organic', 'organic_research', 'seo/organic-rankings', null, 'available', URL_P, SCOPED, { table: /^organic positions in url/i, fixed: { scope: 'url' }, mapUrlToDomain: true, keepUrl: true, description: 'Keywords one URL ranks for (server-side relative_url filter). Paid on run=true: one Labs call, cached 7 days.' }),
  R('domain_organic_organic', 'competitors_research', 'seo/organic-rankings', 'competitors', 'available', DOMAIN_P, COMPETITORS, { description: 'Organic competitors with keyword overlap.' }),
  // keyword_research
  R('phrase_this', 'keyword_research', 'seo/keyword-overview', null, 'available', PHRASE_P, null, { kpis: PHRASE_KPIS, description: 'One keyword: volume, difficulty, CPC, competition, intent, trend.' }),
  R('phrase_all', 'keyword_research', 'seo/keyword-overview', null, 'partial', PHRASE_P, null, { kpis: PHRASE_KPIS, reason: 'One database per call (pass database or location); Semrush returns all databases at once.' }),
  R('phrase_these', 'keyword_research', 'seo/keyword-overview', 'bulk', 'partial', { phrase: { type: 'string', description: 'Keywords separated by ";" (Semrush) or newlines.' }, ...db }, KEYWORDS, { reason: 'Bulk table of volume/KD/CPC/intent.', bulk: true }),
  R('phrase_organic', 'keyword_research', 'seo/serp-checker', null, 'available', PHRASE_P, SERP, { description: 'The live organic top results for a keyword.' }),
  R('phrase_adwords', 'keyword_research', 'seo/serp-checker', null, 'partial', PHRASE_P, SERP, { reason: 'Paid items from the live search. Use phrase_adwords_historical for saved project checks.' }),
  R('phrase_related', 'keyword_research', 'seo/keyword-magic-tool', 'keywords', 'available', PHRASE_P, KEYWORDS, { description: 'Related keywords, suggestions and ideas for a seed.' }),
  R('phrase_fullsearch', 'keyword_research', 'seo/keyword-magic-tool', 'keywords', 'available', PHRASE_P, KEYWORDS, { description: 'Phrase and broad match variations of a seed.' }),
  R('phrase_questions', 'keyword_research', 'seo/keyword-magic-tool', 'questions', 'available', PHRASE_P, KEYWORDS, { description: 'Question keywords for a seed (Labs + People Also Ask).' }),
  R('phrase_kdi', 'keyword_research', 'seo/keyword-overview', null, 'available', PHRASE_P, null, { kpis: K({ Ph: ['Keyword', /^$/], Kd: ['Keyword Difficulty Index', /kd/i] }) }),
  R('phrase_adwords_historical','keyword_research','ads/advertising-research','keyword-history','partial',AD_HISTORY_INPUT,
    {Dn:COL.Dn,Dt:C('Date',/^date$/i),Po:COL.Po,Ur:COL.Ur,Tt:C('Title',/^title$/i),Ds:C('Description',/^description$/i)}, {
      table:/^Saved keyword ads$/, readOnly:true, standaloneParams:true, required:['project','phrase'], validate:validateAdHistory,
      fixed:{tab:'keyword-history'}, closest:'phrase_adwords',
      description:'Search saved keyword ad copies, advertisers and check results in one project.',
      reason:'Only saved checks are available. Dates refer to the saved run, including any reused cache. No market-wide archive, traffic or spend estimates.',
      cost:{class:'free',estimate_usd:0,per:'free',endpoints:[],note:'Saved project observations only.',quote:'No external requests.'},
      output:{tables:['Saved keyword ads','Check coverage'],note:'Most recent 30 matching runs per page. Check result.extra.before_id for older pages. Inspect the second table for failed checks and zero ads.'},
    }),
  // backlinks_research
  R('backlinks_overview', 'backlinks_research', 'seo/backlinks', 'overview', 'available', TARGET_P, null, { kpis: BACKLINK_KPIS, description: 'Backlink totals and authority for a domain.' }),
  R('backlinks', 'backlinks_research', 'seo/backlinks', 'backlinks', 'available', TARGET_P, BACKLINKS, { description: 'Backlinks of a domain.' }),
  R('backlinks_refdomains', 'backlinks_research', 'seo/referring-domains', 'active', 'available', TARGET_P, REFDOMAINS, { description: 'Referring domains of a domain.' }),
  R('backlinks_anchors', 'backlinks_research', 'seo/backlinks', 'anchors', 'available', TARGET_P, ANCHORS, { description: 'Anchor texts of a domain\'s backlinks.' }),
  R('backlinks_pages', 'backlinks_research', 'seo/backlinks', 'pages', 'available', TARGET_P, cols('Ur backlinks_num domains_num'), { description: 'Indexed pages of a domain by backlinks.' }),
  R('backlinks_historical', 'backlinks_research', 'seo/backlinks', 'overview', 'partial', TARGET_P, cols('Mo'), { table: /new and lost/i, reason: 'New and lost backlinks per period, not Semrush\'s full history.' }),
  R('backlinks_categories', 'backlinks_research', 'seo/backlinks', 'overview', 'partial', TARGET_P, cols('domain'), { table: /categor/i, reason: 'Referring domain categories from our backlink data.' }),
  // ---- r13-links ---- (round 13 track 2: TLD + country tables read the cached summary at $0; referring IPs are one priced Run)
  R('backlinks_tld', 'backlinks_research', 'seo/backlinks', 'tld', 'available', TARGET_P, { zone: C('zone', /^tld$/i), domains_num: C('domains_num', /^domains$/i), backlinks_num: C('backlinks_num', /^links$/i) }, { table: /by tld/i, description: 'Referring links by TLD from the cached backlinks summary ($0); referring domains per TLD from the cached list.' }),
  R('backlinks_geo', 'backlinks_research', 'seo/backlinks', 'geo', 'available', TARGET_P, { country: C('country', /^country$/i), domains_num: C('domains_num', /^domains$/i), backlinks_num: C('backlinks_num', /^links$/i) }, { table: /by country/i, description: 'Referring links by country from the cached backlinks summary ($0). Domains per country are not in the summary and are reported missing.' }),
  R('backlinks_refips', 'backlinks_research', 'seo/referring-domains', 'ips', 'available', TARGET_P, { ip: C('ip', /^network$/i), domains_num: C('domains_num', /^domains$/i), backlinks_num: C('backlinks_num', /^backlinks$/i), first_seen: C('first_seen', /^firstSeen$/i), country: C('country', /^country$/i) }, { table: /referring ips/i, description: 'Referring IPs from DataForSEO referring_networks (about $0.02-0.03 per call, only on run=true; cached 7 days). Country per IP is not returned and is reported missing.' }),
  // ---- end r13-links ----
  R('backlinks_ascore_profile', 'backlinks_research', 'seo/backlinks', 'overview', 'partial', TARGET_P, { ascore: C('ascore', /^band$/i), domains_num: C('domains_num', /^domains$/i) }, { table: /^referring domains by authority/i, reason: 'Authority bands of ten (0-10 ... 91-100), not one row per score, over the referring domains fetched on the overview page rather than the whole index. Same calls as backlinks_overview.' }),
  R('backlinks_categories_profile', 'backlinks_research', 'seo/backlinks', 'repo-categories', 'partial', CATEGORY_PROFILE_INPUT,
    { category_path: C('category_path', /^path$/), domains_num: COL.domains_num, backlinks_num: C('backlinks_num', /^links$/) }, {
      table: /^Referring-domain categories for /, readOnly: true, standaloneParams: true, required: ['target'], validate: validateCategoryProfile,
      fixed: { tab: 'repo-categories' },
      description: 'Count referring domains and live source pages by cached Google category codes in this workspace.',
      reason: 'backlinks_num counts saved source pages with a live link, once per URL. Categories use the saved source host before redirects. Unclassified domains count toward coverage but have no category row. Vendor category names and ratings are unavailable.',
      cost: { class: 'free', estimate_usd: 0, per: 'free', endpoints: [], note: 'Reads the repository and category cache only, even with run=true.', quote: 'No external requests.' },
      output: {
        kpis: ['Live referring domains', 'Classified', 'Unclassified'], tables: ['Referring-domain categories'],
        note: 'Each row groups the cached top category path by Google codes. Up to 100 paths, ordered by referring domains then live source pages. Coverage counts include all paths and distinguish missing lookups from cached responses without a category.',
      },
    }),
  // competitors_research
  R('backlinks_competitors', 'competitors_research', 'seo/competitor-backlinks', null, 'partial', TARGET_P, null, { reason: 'Our own search+crawl backlink engine, not an index-wide competitor list.' }),
  R('backlinks_matrix', 'competitors_research', 'seo/backlink-gap', null, 'available', { ...TARGET_P, competitors: { type: 'array', items: { type: 'string' }, maxItems: 4 } }, cols('domain'), { description: 'Referring domains that link to competitors but not to you.' }),
  R('backlinks_comparison', 'competitors_research', 'seo/backlinks', 'bulk', 'available', { ...TARGET_P, competitors: { type: 'array', items: { type: 'string' }, maxItems: 4 } }, cols('Dn ascore total domains_num'), { description: 'Several domains side by side on authority, backlinks, referring domains.' }),
  R('domain_domains', 'competitors_research', 'seo/keyword-gap', 'shared', 'available', { ...DOMAIN_P, competitors: { type: 'array', items: { type: 'string' }, maxItems: 4 } }, KEYWORDS, { description: 'Keyword overlap between a domain and up to 4 competitors.' }),
  R('domain_adwords_adwords', 'competitors_research', 'ads/advertising-research', 'competitors', 'partial', DOMAIN_P, COMPETITORS, { reason: 'Paid competitors from Labs estimates.' }),
  // paid_search_research
  R('domain_adwords', 'paid_search_research', 'ads/advertising-research', 'positions', 'partial', DOMAIN_P, ORGANIC, { reason: 'Paid positions are Labs estimates, not an ads crawl.' }),
  R('domain_adwords_unique', 'paid_search_research', 'ads/advertising-research', 'ads-copies', 'partial', DOMAIN_P, null, { reason: 'Ad copies seen on the SERPs we query live.' }),
  R('domain_adwords_historical', 'paid_search_research', 'ads/advertising-research', 'history', 'partial', DOMAIN_P, null, { reason: 'Observed copies for this domain from up to 30 saved runs in the project.' }),
  R('subdomain_adwords', 'paid_search_research', 'ads/advertising-research', 'positions', 'partial', DOMAIN_P, ORGANIC, { reason: 'Pass the subdomain as domain.' }),
  // shopping_research
  shoppingReport('domain_shopping','keywords','Best observed paid placement for this merchant per saved Shopping check.',
    {Ph:COL.Ph,Po:COL.Po,Sn:C('Shop Name',/^seller$/),...listingFields}),
  shoppingReport('domain_shopping_unique','listings','Distinct paid product titles, keyword counts and price from the newest matching saved job.',
    {...listingFields,Pc:COL.Pc,Dn:COL.Dn}),
  shoppingReport('domain_shopping_shopping','competitors','Merchants appearing alongside this domain in the same saved paid Shopping checks.',
    {Dn:COL.Dn,Np:C('Common Keywords',/^common$/),Sh:C('PLA Keywords',/^shoppingKeywords$/),location:listingFields.location}),
  // traffic_overview (Semrush Trends: clickstream). We have GA4 for our sites and Labs estimates for any domain.
  R('summary', 'traffic_overview', 'traffic/overview', null, 'partial', DOMAIN_P, null, { reason: 'Organic traffic estimate (DataForSEO Labs) for any domain, GA4 for our sites; not clickstream visits.' }),
  R('summary_by_day', 'traffic_overview', 'traffic/daily-trends', null, 'partial', {}, null, { reason: 'GA4, own project sites only.' }),
  R('sources', 'traffic_overview', 'traffic/sources-destinations', null, 'partial', {}, null, { reason: 'GA4, own project sites only.' }),
  R('destinations', 'traffic_overview', 'traffic/sources-destinations', null, 'partial', {}, null, { reason: 'GA4, own project sites only.' }),
  R('geo', 'traffic_overview', 'traffic/regions', null, 'partial', {}, null, { reason: 'GA4, own project sites only.' }),
  R('subdomains', 'traffic_overview', 'traffic/subfolders-subdomains', null, 'partial', DOMAIN_P, null, { reason: 'Labs estimate / GA4.' }),
  R('subfolders', 'traffic_overview', 'traffic/subfolders-subdomains', null, 'partial', DOMAIN_P, null, { reason: 'Labs estimate / GA4.' }),
  R('toppages', 'traffic_overview', 'traffic/top-pages', null, 'partial', DOMAIN_P, PAGES, { reason: 'Labs organic estimate / GA4.' }),
  R('traffic_rank', 'traffic_overview', 'traffic/trending-websites', null, 'partial', DOMAIN_P, null, { reason: 'Trending websites, not a clickstream rank.' }),
  NA('purchase_conversion', 'traffic_overview', 'Needs clickstream panel data; RankHub has no honest source.'),
  NA('categories', 'traffic_overview', 'Needs clickstream panel data; RankHub has no honest source.'),
  NA('accuracy', 'traffic_overview', 'Semrush data-accuracy metadata; not applicable.'),
  // audience_research
  R('age_and_sex_distribution', 'audience_research', 'traffic/audience-demographics', null, 'partial', {}, null, { reason: 'GA4 demographics (Google signals), own project sites only.' }),
  R('social_media', 'audience_research', 'social/analytics', null, 'partial', {}, null, { reason: 'Our own pages (Meta Graph / GA4).' }),
  NA('audience_insights', 'audience_research', 'Audience overlap needs clickstream panel data; RankHub has no honest source.', 'traffic/audience-overlap'),
  R('audience_interests', 'audience_research', 'traffic/audience-demographics', 'interests', 'partial', {
    target: { type: 'string', description: 'Domain of a workspace project with its own GA4 property.' },
    date: { type: 'string', enum: ['7d', '30d', '90d', '12m'], default: '30d' },
  }, { target: C('target', /^target$/i), category: C('category', /^brandingInterest$/i), users: C('users', /^totalUsers$/i) }, {
    table: /^Interests$/i, fixed: { tab: 'interests' },
    description: 'GA4 interests and user counts for the selected project’s connected property.',
    reason: 'Own GA4 property only. Categories overlap and depend on consent and privacy thresholds. No third-party panel, users_score, country, device_type or display_date breakdown.',
  }),
  NA('household_distribution', 'audience_research', 'Needs panel data; RankHub has no honest source.'),
  NA('income_distribution', 'audience_research', 'Needs panel data; RankHub has no honest source.'),
  NA('education_distribution', 'audience_research', 'Needs panel data; RankHub has no honest source.'),
  NA('occupation_distribution', 'audience_research', 'Needs panel data; RankHub has no honest source.'),
  // position_tracking (project based: pass project or project_domain)
  R('tracking_overview_organic', 'position_tracking', 'seo/position-tracking', 'overview', 'available', {}, null, { description: 'Visibility, average position and tracked keywords for a project.' }),
  R('tracking_position_organic', 'position_tracking', 'seo/position-tracking', 'rankings', 'available', {}, cols('Ph Po Pd Nq Kd Ur'), { table: /^rankings/i, description: 'Tracked keyword positions per location and device.' }),
  R('tracking_visibility_organic', 'position_tracking', 'seo/position-tracking', 'overview', 'available', {}, null, { description: 'Visibility trend of a project.' }),
  R('tracking_competitors_organic', 'position_tracking', 'seo/position-tracking', 'competitors', 'available', {}, null, { description: 'Competitors discovered from the tracked SERPs.' }),
  R('tracking_landing_pages_organic', 'position_tracking', 'seo/position-tracking', 'pages', 'available', {}, null, { description: 'Landing pages ranking for tracked keywords.' }),
  R('tracking_campaign_dates', 'position_tracking', 'seo/position-tracking', 'overview', 'available', {}, null),
  // r13-seo (API backlog #6): paid items are parsed from the rank-check SERPs already bought (no extra call, $0).
  R('tracking_position_adwords', 'position_tracking', 'seo/position-tracking', 'paid', 'available', {}, cols('Ph Po Ur'), { table: /^paid positions/i, description: 'Our ad position and the advertisers per tracked keyword, from the stored rank checks.' }),
  // 2026-11-23: the Paid positions tab also lists the advertisers and our ad landing pages from the same stored checks ($0).
  R('tracking_competitors_adwords', 'position_tracking', 'seo/position-tracking', 'paid', 'available', {}, { domain: C('domain', /^domain$/i), serps: C('serps', /^serps$/i), share: C('share', /^share$/i) }, { table: /^advertisers on tracked/i, description: 'Advertisers on the tracked SERPs: how many tracked keyword x location x device checks showed each one\'s ad, from the stored rank checks ($0).' }),
  R('tracking_landing_pages_adwords', 'position_tracking', 'seo/position-tracking', 'paid', 'available', {}, { Ur: C('Url', /^url$/i), Pc: C('Number of Keywords', /^keywords$/i), Po: C('Position', /^best$/i) }, { table: /^our ad landing pages/i, description: 'Our ad URLs on the tracked SERPs, with the keywords that showed them and the best paid position ($0).' }),
  R('tracking_visibility_adwords', 'position_tracking', 'seo/position-tracking', 'paid', 'partial', {}, { Dt: C('Date', /^date$/i), Vi: C('Visibility', /^visibility$/i), Nk: C('Number of Keywords', /^checks$/i) }, { table: /^paid visibility by check date/i, reason: 'Share of tracked checks per day in which our ad showed (last 90 days of stored checks), not Semrush\'s click-weighted paid visibility.' }),
  R('tracking_overview_adwords', 'position_tracking', 'seo/position-tracking', 'paid', 'partial', {}, null, { reason: 'Counts from the latest stored checks. Visible ad share measures only the tracked search sample.' }),
  // site_audit (project based)
  R('siteaudit_info', 'site_audit', 'seo/site-audit', null, 'available', {}, null, { description: 'Health score, errors, warnings, notices of the last crawl.' }),
  R('siteaudit_snapshot', 'site_audit', 'seo/site-audit', null, 'available', {}, null, { description: 'The latest crawl snapshot and diff against the previous one.' }),
  R('siteaudit_launch', 'site_audit', 'seo/site-audit', null, 'available', {}, null, { action: 'start', description: 'Queue a new crawl (free): run=true.' }),
  // local
  R('map_rank_tracker', 'local', 'local/map-rank', null, 'available', { keyword: { type: 'string' } }, null, { description: 'Local pack position per grid point (DataForSEO Maps).' }),
  R('reviews', 'local', 'local/reviews', null, 'available', {}, null, { description: 'Google reviews of the project business.' }),
];

/** Semrush params -> RankHub tool args. */
export function mapSemrushParams(report, p = {}) {
  if (report.name === 'backlinks_categories_profile') return { domain: categoryTarget(p.target), ...report.fixed };
  const out = {};
  for (const [k, v] of Object.entries(p)) {
    if (['database', 'phrase', 'target', 'target_type', 'export_columns', 'display_offset', 'display_sort', 'display_filter', 'type', 'key'].includes(k)) continue;
    out[k] = v;
  }
  if (p.database && out.location == null) {
    const code = DATABASES[String(p.database).toLowerCase()];
    if (code) out.location = code;
  }
  if (report.name === 'audience_interests' && p.target) {
    // Resolve the target to a real workspace project. Keep it for comparison when a project ID is supplied too.
    out.target = String(p.target);
    if (!out.project_domain && !out.project) out.project_domain = out.target;
  }
  if (p.target && !out.domain) out.domain = String(p.target);
  if (p.phrase && !out.keyword) {
    if (report.bulk) out.params = { ...(out.params || {}), bulk: String(p.phrase).split(/[;\n]/).map((s) => s.trim()).filter(Boolean).join('\n') };
    else out.keyword = String(p.phrase);
  }
  if (report.fixed) Object.assign(out, report.fixed); // r13-seo
  if (report.mapUrlToDomain && out.url && !out.domain) {
    try { out.domain = new URL(String(out.url).includes('://') ? out.url : `https://${out.url}`).hostname.replace(/^www\./, ''); } catch { /* left as is */ }
    if (!report.keepUrl) delete out.url; // r13-seo: url_organic keeps the URL for the relative_url filter
  }
  return out;
}
