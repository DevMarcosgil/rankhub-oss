// Live business-search fetchers for the Lead Builder, over the repo's own
// DataForSEO lane (src/data/dataforseo.js): the fleet credential resolves
// there, spend reserves/settles through the workspace budget there, and
// the provider's settled charge — not the catalog estimate — is what the
// engine's ledger is fed. This module is the ONLY place the engine's
// injected fetchBusinesses touches the network.
import { call, items, isConfigured } from '../data/dataforseo.js';
import { adapterById, dollarsToMicro, canonicalLocationName } from './engine.js';

export { isConfigured };

// Build the DataForSEO task for a campaign spec + adapter. Maps SERP is
// the proven dry-run path (100 Lexington accountants, one live call);
// Business Listings is the alternate catalog entry. The location is
// canonicalized here as well as at spec build: specs stored before the
// canonicalization fix carry the short "City, ST" form the endpoints
// reject (40501), and a stored campaign must run without being recreated.
export function taskFor(adapterId, spec) {
  if (adapterId === 'dataforseo-business-listings') {
    return {
      categories: [spec.category],
      location_name: canonicalLocationName(spec.geo.locationName),
      limit: spec.depth,
      filters: [],
    };
  }
  return {
    keyword: spec.category,
    location_name: canonicalLocationName(spec.geo.locationName),
    language_code: 'en',
    depth: spec.depth,
  };
}

// Returns the engine's fetchBusinesses({ spec, page }). Maps/Listings
// live calls return their full depth in one response, so page 0 is the
// only page; later pages report hasMore=false without spending.
export function makeDataForSeoFetcher({ workspaceId } = {}) {
  return async function fetchBusinesses({ spec, page }) {
    if (page > 0) return { businesses: [], costMicro: 0, hasMore: false };
    const adapter = adapterById(spec.businessAdapter) || adapterById('dataforseo-maps-serp');
    const res = await call(adapter.endpoint, taskFor(adapter.id, spec), { workspaceId, ttlDays: 1 });
    const businesses = items(res);
    return {
      businesses,
      // The provider's settled charge for this call, in micro-dollars.
      // Cached replays cost $0 (call() reports cost 0) and ledger as $0.
      costMicro: dollarsToMicro(res.cost || 0),
      hasMore: false,
    };
  };
}
