// Production adapters for the enrichment waterfall — thin wrappers over
// the repo's own proven clients. Tier 1: DataForSEO Google Maps SERP
// (the Lead Builder's proven path; the fleet credential and budget live
// in src/data/dataforseo.js, and the provider's settled charge is what
// the ledger is fed). Tier 2: Firecrawl scrape of the business website
// (src/backlinks/firecrawl.js), mined for a public email/phone the Maps
// listing did not carry. Tier 3 (emailfind, src/gtm/email-finder.js):
// the playbook's DIY email finder — verify a scraped address, else
// name permutations on the business domain, through MillionVerifier;
// it runs as the waterfall's email phase (src/gtm/waterfall.js), after
// the enrichment tiers, and only a verifier 'ok' marks a contact
// outreach-ready. Prices are the catalog estimates in
// src/data/dataforseo.js (Maps advanced $0.003/call); Firecrawl is
// declared at $0.001/page as an ESTIMATE — provider invoices remain
// authoritative, per the repo's pricing convention.
import { call, items, isConfigured } from '../data/dataforseo.js';
import { canonicalLocationName } from '../lead-builder/engine.js';
import { firecrawlScrape, firecrawlConfigured } from '../backlinks/firecrawl.js';
import { createEmailFinder } from './email-finder.js';

export const DFS_MAPS_MICRO = 3000; // $0.003 — serp/google/maps/live/advanced estimate
export const FIRECRAWL_MICRO = 1000; // $0.001/page — estimate, see header

const norm = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export function productionAdapters({ workspaceId } = {}) {
  return {
    dataforseo: {
      priceMicro: DFS_MAPS_MICRO,
      enrich: async (contact) => {
        if (!isConfigured()) return { hit: false, costMicro: 0, data: { error: 'DataForSEO is not configured' } };
        const business = String(contact.company || contact.name || '').trim();
        const place = [contact.city, contact.state].filter(Boolean).join(', ');
        if (!business || !place) return { hit: false, costMicro: 0, data: { skipped: 'no business name or location to search' } };
        const res = await call('serp/google/maps/live/advanced', {
          keyword: business,
          location_name: canonicalLocationName(place.includes(',') ? place : `${place}, United States`),
          language_code: 'en', depth: 3,
        }, { workspaceId, ttlDays: 1 });
        const found = items(res);
        const want = norm(business);
        const match = found.find((it) => {
          const title = norm(it.title || it.name || '');
          return title && (title.includes(want) || want.includes(title));
        }) || null;
        const costMicro = Math.round((Number(res.cost) || 0) * 1000000);
        if (!match) return { hit: false, costMicro, data: { results: found.length } };
        return {
          hit: true, costMicro,
          data: {
            website: match.url || match.domain || null,
            rating: match.rating?.value ?? match.rating ?? null,
            reviews: match.rating?.votes_count ?? match.reviews_count ?? null,
            address: match.address || null,
            phone: match.phone || null,
          },
        };
      },
    },
    firecrawl: {
      priceMicro: FIRECRAWL_MICRO,
      enrich: async (contact) => {
        if (!firecrawlConfigured()) return { hit: false, costMicro: 0, data: { error: 'Firecrawl is not configured' } };
        const site = String(contact.website || '').trim();
        if (!site) return { hit: false, costMicro: 0, data: { skipped: 'no website to scrape' } };
        const page = await firecrawlScrape(site.startsWith('http') ? site : `https://${site}`);
        if (!page.ok) return { hit: false, costMicro: FIRECRAWL_MICRO, data: { error: page.error } };
        const emails = [...new Set((page.html.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) || []).map((e) => e.toLowerCase()))].slice(0, 3);
        const phones = [...new Set(page.html.replace(/<[^>]+>/g, ' ').match(/\+?1?[\s.-]?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}/g) || [])].slice(0, 3);
        if (!emails.length && !phones.length) return { hit: false, costMicro: FIRECRAWL_MICRO, data: {} };
        return { hit: true, costMicro: FIRECRAWL_MICRO, data: { emails, phones, finalUrl: page.finalUrl } };
      },
    },
    emailfind: createEmailFinder(),
  };
}
