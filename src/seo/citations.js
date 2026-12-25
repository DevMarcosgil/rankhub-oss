// Citation sources for a US local service business (2026-11-30): the ~80 places a local contractor
// can be listed, with the canonical claim/signup entry point for each. This catalog is the single
// source for Local > Listings (DIRECTORIES in src/tools/local.js re-exports it) and for the
// citation-gap actions in the unified optimizer queue.
//
// Fields:
//   domain   the host a SERP/listing URL is matched on
//   name     display name
//   signup   where a human claims or creates the listing (URLs are the business entry points as of
//            2026-11; aggregators marked checkVia 'manual' take data by submission, not self-signup)
//   tier     1 = feeds Google/Bing/Apple/AI answers directly, or a top lead source for contractors
//            2 = major directory or data aggregator (its data syndicates to many smaller sites)
//            3 = long tail and trade-specific directories
//   cost     free | freemium (free listing, paid extras) | paid (listing/leads cost money)
//   address  required = will not list without a street address · hideable = takes an address but
//            can show as a service-area business · none = no address needed
//   checkVia serp = presence can be detected from Google SERPs (the Listings check) ·
//            manual = never surfaces reliably in SERPs; presence is proven by a saved listing URL
//
// NAP doctrine: one canonical name / phone / website everywhere. For Acme Roofing that is
// "Acme Roofing", (555) 010-0100, acmeroofing.example — a service-area business with no
// public street address, so every 'required' row is an owner decision, not an auto-signup.

const S = (domain, name, signup, tier, cost, address, checkVia = 'serp') => ({ domain, name, signup, tier, cost, address, checkVia });

export const CITATION_SOURCES = [
  // --- Tier 1: the feeds and the lead sources -------------------------------------------------
  S('google.com', 'Google Business Profile', 'https://business.google.com/', 1, 'free', 'hideable', 'manual'),
  S('bingplaces.com', 'Bing Places', 'https://www.bingplaces.com/', 1, 'free', 'hideable'),
  S('apple.com', 'Apple Business Connect', 'https://businessconnect.apple.com/', 1, 'free', 'hideable', 'manual'),
  S('yelp.com', 'Yelp', 'https://biz.yelp.com/', 1, 'freemium', 'hideable'),
  S('facebook.com', 'Facebook', 'https://www.facebook.com/pages/create', 1, 'free', 'none'),
  S('bbb.org', 'Better Business Bureau', 'https://www.bbb.org/', 1, 'freemium', 'required'),
  S('angi.com', 'Angi', 'https://www.angi.com/pro', 1, 'paid', 'hideable'),
  S('thumbtack.com', 'Thumbtack', 'https://www.thumbtack.com/pro', 1, 'paid', 'hideable'),
  S('houzz.com', 'Houzz', 'https://www.houzz.com/pro', 1, 'freemium', 'hideable'),
  S('homeadvisor.com', 'HomeAdvisor (Angi)', 'https://www.homeadvisor.com/pro', 1, 'paid', 'hideable'),
  S('nextdoor.com', 'Nextdoor', 'https://business.nextdoor.com/', 1, 'freemium', 'hideable'),
  S('foursquare.com', 'Foursquare', 'https://foursquare.com/business', 1, 'free', 'hideable'),
  S('mapquest.com', 'MapQuest', 'https://www.mapquest.com/', 1, 'free', 'hideable'),
  S('yellowpages.com', 'Yellow Pages', 'https://www.yellowpages.com/advertise', 1, 'freemium', 'hideable'),
  // --- Tier 2: major directories + the aggregators that syndicate to hundreds of sites ---------
  S('data-axle.com', 'Data Axle (aggregator)', 'https://www.data-axle.com/', 2, 'free', 'hideable', 'manual'),
  S('localeze.com', 'Neustar Localeze (aggregator)', 'https://www.localeze.com/', 2, 'paid', 'hideable', 'manual'),
  S('expressupdate.com', 'Express Update (Data Axle)', 'https://www.expressupdate.com/', 2, 'free', 'hideable', 'manual'),
  S('superpages.com', 'Superpages', 'https://www.superpages.com/advertise', 2, 'freemium', 'hideable'),
  S('dexknows.com', 'DexKnows', 'https://www.dexknows.com/', 2, 'freemium', 'hideable'),
  S('merchantcircle.com', 'MerchantCircle', 'https://www.merchantcircle.com/signup', 2, 'free', 'hideable'),
  S('manta.com', 'Manta', 'https://www.manta.com/claim', 2, 'freemium', 'hideable'),
  S('chamberofcommerce.com', 'Chamber of Commerce', 'https://www.chamberofcommerce.com/add-business', 2, 'free', 'hideable'),
  S('linkedin.com', 'LinkedIn', 'https://www.linkedin.com/company/setup/new/', 2, 'free', 'none'),
  S('instagram.com', 'Instagram', 'https://www.instagram.com/', 2, 'free', 'none'),
  S('alignable.com', 'Alignable', 'https://www.alignable.com/', 2, 'freemium', 'hideable'),
  S('hotfrog.com', 'Hotfrog', 'https://www.hotfrog.com/add-business', 2, 'free', 'hideable'),
  S('cylex.us.com', 'Cylex', 'https://www.cylex.us.com/register', 2, 'free', 'hideable'),
  S('brownbook.net', 'Brownbook', 'https://www.brownbook.net/add-business', 2, 'free', 'hideable'),
  S('ezlocal.com', 'EZlocal', 'https://ezlocal.com/business-add', 2, 'free', 'hideable'),
  S('citysquares.com', 'CitySquares', 'https://citysquares.com/add-business', 2, 'free', 'hideable'),
  S('showmelocal.com', 'ShowMeLocal', 'https://www.showmelocal.com/add-business', 2, 'free', 'hideable'),
  S('kudzu.com', 'Kudzu', 'https://www.kudzu.com/', 2, 'free', 'hideable'),
  S('local.com', 'Local.com', 'https://www.local.com/', 2, 'free', 'hideable'),
  S('tupalo.com', 'Tupalo', 'https://tupalo.com/', 2, 'free', 'hideable'),
  S('n49.com', 'N49', 'https://www.n49.com/', 2, 'free', 'hideable'),
  S('golocal247.com', 'GoLocal247', 'https://www.golocal247.com/', 2, 'free', 'hideable'),
  S('aroundme.com', 'AroundMe', 'https://www.aroundme.com/', 2, 'free', 'hideable'),
  S('local.yahoo.com', 'Yahoo Local', 'https://biz.yelp.com/', 2, 'freemium', 'hideable'),
  S('whitepages.com', 'Whitepages', 'https://www.whitepages.com/', 2, 'freemium', 'hideable'),
  S('411.com', '411.com', 'https://www.411.com/', 2, 'free', 'hideable'),
  S('citysearch.com', 'Citysearch', 'https://www.citysearch.com/', 2, 'free', 'hideable'),
  S('insiderpages.com', 'InsiderPages', 'https://www.insiderpages.com/', 2, 'free', 'hideable'),
  S('judysbook.com', "Judy's Book", 'https://www.judysbook.com/', 2, 'free', 'hideable'),
  S('elocal.com', 'eLocal', 'https://www.elocal.com/', 2, 'paid', 'hideable'),
  S('dnb.com', 'Dun & Bradstreet', 'https://www.dnb.com/', 2, 'freemium', 'required', 'manual'),
  S('crunchbase.com', 'Crunchbase', 'https://www.crunchbase.com/', 2, 'freemium', 'none', 'manual'),
  S('openstreetmap.org', 'OpenStreetMap', 'https://www.openstreetmap.org/', 2, 'free', 'hideable', 'manual'),
  S('here.com', 'HERE WeGo', 'https://wego.here.com/', 2, 'free', 'hideable', 'manual'),
  S('tomtom.com', 'TomTom MapShare', 'https://www.tomtom.com/en_us/maps/mapshare/', 2, 'free', 'hideable', 'manual'),
  S('waze.com', 'Waze', 'https://www.waze.com/', 2, 'free', 'hideable', 'manual'),
  // --- Tier 3: long tail + trade-specific ------------------------------------------------------
  S('porch.com', 'Porch', 'https://pro.porch.com/', 3, 'paid', 'hideable'),
  S('buildzoom.com', 'BuildZoom', 'https://www.buildzoom.com/contractor-signup', 3, 'freemium', 'hideable'),
  S('networx.com', 'Networx', 'https://www.networx.com/pro', 3, 'paid', 'hideable'),
  S('homeguide.com', 'HomeGuide', 'https://homeguide.com/pro', 3, 'paid', 'hideable'),
  S('craftjack.com', 'CraftJack', 'https://www.craftjack.com/', 3, 'paid', 'hideable'),
  S('bark.com', 'Bark', 'https://www.bark.com/en/us/pro/', 3, 'paid', 'hideable'),
  S('expertise.com', 'Expertise.com', 'https://www.expertise.com/', 3, 'free', 'hideable', 'manual'),
  S('threebestrated.com', 'ThreeBestRated', 'https://threebestrated.com/', 3, 'free', 'hideable', 'manual'),
  S('birdeye.com', 'Birdeye', 'https://birdeye.com/', 3, 'paid', 'hideable', 'manual'),
  S('trustpilot.com', 'Trustpilot', 'https://business.trustpilot.com/', 3, 'freemium', 'none'),
  S('sitejabber.com', 'Sitejabber', 'https://www.sitejabber.com/business', 3, 'freemium', 'none'),
  S('consumeraffairs.com', 'ConsumerAffairs', 'https://www.consumeraffairs.com/business/', 3, 'paid', 'none', 'manual'),
  S('yellowbot.com', 'YellowBot', 'https://www.yellowbot.com/', 3, 'free', 'hideable'),
  S('findopen.com', 'FindOpen', 'https://findopen.com/', 3, 'free', 'hideable'),
  S('cybo.com', 'Cybo', 'https://www.cybo.com/', 3, 'free', 'hideable'),
  S('tuugo.us', 'Tuugo', 'https://www.tuugo.us/', 3, 'free', 'hideable'),
  S('misterwhat.com', 'MisterWhat', 'https://www.misterwhat.com/', 3, 'free', 'hideable'),
  S('opendi.us', 'Opendi', 'https://www.opendi.us/', 3, 'free', 'hideable'),
  S('zaubee.com', 'Zaubee', 'https://zaubee.com/', 3, 'free', 'none'),
  S('gaf.com', 'GAF Contractor Locator', 'https://www.gaf.com/en-us/roofing-contractors', 3, 'paid', 'required', 'manual'),
  S('owenscorning.com', 'Owens Corning Contractor Network', 'https://www.owenscorning.com/roofing-contractors', 3, 'paid', 'required', 'manual'),
  S('certainteed.com', 'CertainTeed Find a Pro', 'https://www.certainteed.com/find-a-professional', 3, 'paid', 'required', 'manual'),
  S('iko.com', 'IKO Contractor Locator', 'https://www.iko.com/na/roofing-contractors/', 3, 'paid', 'required', 'manual'),
  S('nrca.net', 'NRCA Member Directory', 'https://www.nrca.net/', 3, 'paid', 'required', 'manual'),
  S('rooferscoffeeshop.com', 'RoofersCoffeeShop', 'https://www.rooferscoffeeshop.com/', 3, 'freemium', 'none', 'manual'),
  S('kychamber.com', 'Kentucky Chamber', 'https://www.kychamber.com/', 3, 'paid', 'required', 'manual'),
  S('zillow.com', 'Zillow', 'https://www.zillow.com/', 3, 'free', 'hideable'),
  S('realtor.com', 'Realtor.com', 'https://www.realtor.com/', 3, 'free', 'hideable'),
];

export const CITATION_TIER_GAIN = { 1: 6, 2: 3, 3: 1 };
const byDomain = new Map(CITATION_SOURCES.map((s) => [s.domain, s]));
export const citationSource = (domain) => byDomain.get(String(domain || '').replace(/^www\./, '')) || null;

// citationActions(rows, business) -> optimizer actions for every catalog source with no listing.
// rows are the Listings tool's merged rows: { directory, domain, found, status, source }.
// business: { name, phone, website } — the canonical NAP printed into every signup draft.
export function citationActions(rows, business = {}) {
  const rowByDomain = new Map((rows || []).map((r) => [String(r.domain || '').replace(/^www\./, ''), r]));
  const nap = [business.name, business.phone, business.website].filter(Boolean).join(' · ');
  const out = [];
  for (const s of CITATION_SOURCES) {
    const row = rowByDomain.get(s.domain);
    if (row?.found) continue;
    const notChecked = !row || row.status === 'not checked';
    out.push({
      type: 'citation-gap',
      source: 'citations',
      page: null, query: null,
      domain: s.domain,
      tier: s.tier,
      title: `${notChecked ? 'Check and list' : 'List'} ${business.name || 'the business'} on ${s.name}${s.cost === 'paid' ? ' (paid)' : ''}`,
      why: `${s.name} is a tier-${s.tier} citation source${s.tier === 1 ? ' — it feeds search, maps or AI answers directly, or sends contractor leads' : s.tier === 2 ? ' — its data syndicates to many smaller directories' : ''}, and ${notChecked ? 'no listing has been verified there' : 'the latest check found no listing there'}. Inconsistent or missing citations are the most common reason a service-area business is invisible in map results.`,
      gain: CITATION_TIER_GAIN[s.tier] || 1,
      gainBasis: `heuristic tier weight (tier ${s.tier} = ${CITATION_TIER_GAIN[s.tier] || 1}) — citation consistency supports local-pack visibility; this is a planning weight, not a measured click forecast`,
      fix: {
        kind: 'citation-signup',
        signup: s.signup,
        draft: [
          `Sign up / claim at: ${s.signup}`,
          `Use this exact NAP everywhere: ${nap || '(set the business name, phone and website first)'}`,
          s.address === 'required' ? 'This source requires a street address — owner decision needed before signup (a service-area business may prefer to skip it).' : s.address === 'hideable' ? 'Set the business as service-area and hide the street address if it offers the choice.' : 'No street address needed.',
          s.cost === 'paid' ? 'Paid source: the listing or its leads cost money — owner approves spend first.' : 'Free to list; skip any paid upgrade offered during signup.',
          'After claiming, save the listing URL in Local > Listings so the next check verifies it.',
        ].join('\n'),
      },
    });
  }
  return out.sort((a, b) => a.tier - b.tier || a.title.localeCompare(b.title));
}
