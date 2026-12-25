// OpenPageRank adapter (DATA-BRIDGE B2, option 1). Dormant until OPENPAGERANK_API_KEY is
// set: free key, 10k requests/day, up to 100 domains per request. Returns a 0-100
// authority per domain (page_rank_decimal x 10) so the histogram can use it in place
// of DataForSEO rank / 10. Reads process.env directly (config.js is phase A's file).
//
// Env: OPENPAGERANK_API_KEY  (https://openpagerank.keywordseverywhere.com -> Dashboard, sign in with a Keywords Everywhere key)
const BASE = 'https://openpagerank.keywordseverywhere.com/v1/domains/bulk';
export const NAME = 'openpagerank';
export const ENV = ['OPENPAGERANK_API_KEY'];

export function isConfigured(env = process.env) {
  return !!env.OPENPAGERANK_API_KEY;
}

export function needs() {
  return { what: 'an OpenPageRank API key (free, 10k requests/day)', envVar: 'OPENPAGERANK_API_KEY', how: 'Sign up at domcop.com/openpagerank, copy the key into the environment and restart. Used for the authority histogram and competitor authority; never for link lists.' };
}

// getPageRank(['a.com', 'b.com']) -> Map(domain -> { authority: 0-100, pageRank: 0-10, rank })
// New API (the service moved to Keywords Everywhere, 2026): POST /v1/domains/bulk with
// { domains: [...] } and Authorization: Bearer <key>; response { results: [{ domain, found,
// open_page_rank (0-10), rank, referring_domains, history }] }. found:false (not in the top-10M
// index, true for our two small sites) is left out of the map.
export async function getPageRank(domains, { http = fetch, env = process.env } = {}) {
  if (!isConfigured(env)) throw Object.assign(new Error('OpenPageRank is not configured.'), { code: 'needs_credentials', needs: needs() });
  const list = [...new Set(domains.map((d) => String(d || '').trim().toLowerCase()).filter(Boolean))];
  const out = new Map();
  for (let i = 0; i < list.length; i += 100) {
    const res = await http(BASE, { method: 'POST', headers: { Authorization: `Bearer ${env.OPENPAGERANK_API_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ domains: list.slice(i, i + 100) }) });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`OpenPageRank ${res.status}: ${json.message || json.error || 'error'}`);
    for (const r of json.results || []) {
      if (!r.found || r.open_page_rank == null) continue;
      out.set(r.domain, { authority: Math.round(Number(r.open_page_rank) * 10), pageRank: Number(r.open_page_rank), rank: r.rank ?? null });
    }
  }
  return out;
}
