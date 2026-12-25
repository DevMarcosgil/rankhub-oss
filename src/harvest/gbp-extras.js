// GBP audit extras: the Paige blocks the base audit could not measure — P-F citations/NAP,
// P-G rankings & competitors, P-H1 LLM visibility — from public data only (DataForSEO Maps SERP,
// Business Listings search, LLM Mentions). Everything here takes the repo DataForSEO `call` by
// injection so tests run on fixtures at $0. Results are stored on the audit result as `extras` and
// fed to scoreGbpAudit() as ctx.extras; a feed that fails or is empty yields null, and the scorer
// marks those checks "not measured" instead of guessing.
import { mentionsTask, parseMentions } from '../engines/llm-mentions.js';

export const EXTRAS_COST_ESTIMATE = { localPack: 0.003, citations: 0.01, llmMentions: 0.12 };
const digits = (s) => String(s || '').replace(/\D/g, '').slice(-10);
const normName = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
const hostOf = (u) => { try { return new URL(String(u || '')).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; } };

/**
 * Local pack snapshot + competitor board (P-G1/G2/G3): one Maps SERP for "<category> <city>".
 * Returns our rank, the top-3 board (excluding us) with rating/count/category gaps vs us, and our
 * top-3 share for this snapshot (SoLV proxy: in top 3 or not — the full geo-grid lives in Map Rank).
 */
export function analyzeLocalPack(items = [], info = {}) {
  const oursCid = info.cid != null ? String(info.cid).replace(/\D/g, '') : '';
  const oursName = normName(info.title);
  const ranked = (items || []).filter((i) => i && (i.cid || i.title)).map((it, idx) => ({
    rank: idx + 1,
    cid: it.cid != null ? String(it.cid).replace(/\D/g, '') : null,
    placeId: it.place_id || null,
    title: it.title || null,
    category: it.category || null,
    rating: it.rating?.value ?? null,
    votes: it.rating?.votes_count ?? null,
    isOurs: (oursCid && String(it.cid || '').replace(/\D/g, '') === oursCid) || (oursName && normName(it.title) === oursName),
  }));
  const ours = ranked.find((r) => r.isOurs) || null;
  const competitors = ranked.filter((r) => !r.isOurs).slice(0, 3).map((r) => ({
    ...r,
    ratingGap: ours?.rating != null && r.rating != null ? Math.round((r.rating - ours.rating) * 10) / 10 : null,
    votesGap: ours?.votes != null && r.votes != null ? r.votes - ours.votes : null,
    categoryGap: r.category && info.category && r.category !== info.category ? r.category : null,
  }));
  return {
    keyword: null, // set by the fetcher
    ourRank: ours?.rank ?? null,
    inTop3: !!ours && ours.rank <= 3,
    depth: ranked.length,
    competitors,
  };
}

export async function fetchLocalPack({ call }, info = {}, { locationCode = 2840 } = {}) {
  const city = info.address_info?.city || '';
  const keyword = [info.category, city].filter(Boolean).join(' ').trim();
  if (!keyword) return null;
  const res = await call('serp/google/maps/live/advanced', { keyword, location_code: locationCode, language_code: 'en', depth: 20 }, { ttlDays: 1 });
  const items = res.result?.[0]?.items || [];
  const pack = analyzeLocalPack(items, info);
  pack.keyword = keyword;
  pack.cost = res.cost || 0;
  return pack;
}

/**
 * Citations/NAP from Business Listings (P-F3/F4): listings in the database carrying this business
 * name. Consistent = same phone digits and same website host as the profile. A same-name listing
 * with a different phone or site is a duplicate/legacy candidate (counted, never auto-removed).
 */
export function analyzeCitations(items = [], info = {}) {
  const name = normName(info.title);
  const phone = digits(info.phone);
  const host = hostOf(info.url);
  const mine = (items || []).filter((i) => normName(i.title) === name || (name && normName(i.title).includes(name)));
  const rows = mine.map((i) => {
    const phoneOk = !phone || !i.phone || digits(i.phone) === phone;
    const hostOk = !host || !i.url || hostOf(i.url) === host;
    return { title: i.title || null, phone: i.phone || null, url: i.url || null, address: i.address || null, consistent: phoneOk && hostOk, phoneOk, hostOk };
  });
  return {
    found: rows.length,
    consistent: rows.filter((r) => r.consistent).length,
    duplicates: rows.filter((r) => !r.consistent),
    rows: rows.slice(0, 20),
  };
}

export async function fetchCitations({ call }, info = {}) {
  if (!info.title) return null;
  const res = await call('business_data/business_listings/search/live', { filters: [['title', 'like', `%${info.title}%`]], limit: 50 }, { ttlDays: 1 });
  const items = res.result?.[0]?.items || [];
  const out = analyzeCitations(items, info);
  out.cost = res.cost || 0;
  return out;
}

/**
 * LLM visibility (P-H1): the existing llm-mentions engine, finally run live — mentions of the
 * business's domain in Google AI Overview / ChatGPT answers this period. Found = at least one
 * answer cites the domain or names the business. No domain on the profile = cannot run (null).
 */
export function analyzeMentions(parsed, info = {}) {
  const name = normName(info.title);
  const items = parsed?.items || [];
  const found = items.some((i) => i.ourSource || (name && (i.brands || []).some((b) => normName(b) === name)));
  return { checked: true, found, mentions: items.length, citedIn: parsed?.ourSourceCount || 0, platforms: [...new Set(items.map((i) => i.platform).filter(Boolean))] };
}

export async function fetchLlmVisibility({ call }, info = {}, { locationCode = 2840 } = {}) {
  const domain = info.domain || hostOf(info.url);
  if (!domain) return null;
  const task = mentionsTask(domain, { platform: 'both', limit: 20, locationCode });
  const res = await call('ai_optimization/llm_mentions/search_mentions/live', task, { ttlDays: 1 });
  const parsed = parseMentions(res.result, domain);
  const out = analyzeMentions(parsed, info);
  out.cost = res.cost || 0;
  return out;
}

/** Fetches whichever extras are enabled; a failing feed degrades to null, never fails the audit. */
export async function fetchAuditExtras(deps, info, { locationCode = 2840, llm = false, prevGrid = null } = {}) {
  const safe = async (fn) => { try { return await fn(); } catch { return null; } };
  const [localPack, citations, llmVis] = await Promise.all([
    safe(() => fetchLocalPack(deps, info, { locationCode })),
    safe(() => fetchCitations(deps, info)),
    llm ? safe(() => fetchLlmVisibility(deps, info, { locationCode })) : Promise.resolve(null),
  ]);
  const cost = (localPack?.cost || 0) + (citations?.cost || 0) + (llmVis?.cost || 0);
  return { localPack, citations, llm: llmVis, prevGrid, cost: Math.round(cost * 10000) / 10000 };
}
