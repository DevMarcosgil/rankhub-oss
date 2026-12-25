// Ownership inside a Google/Bing SERP (lane S2, spec row #1): is OUR domain cited in the AI Overview, and do WE hold a slot
// in the local pack. Pure functions over one DataForSEO result object (serp/{google,bing}/organic/live/advanced,
// result[0]); no DB, no HTTP. Field names are the ones the vendor documents (docs.dataforseo.com/v3/serp/google/organic/
// live/advanced, read 2026-10-17); fixtures in test/fixtures/dfs/ are trimmed copies of those pages' own examples.
//
// What the vendor documents (and what this reads):
//   ai_overview            one item. asynchronous_ai_overview true = the block exists but its content was NOT loaded
//                          (needs load_async_ai_overview in the request). items[] = ai_overview_element (with its own
//                          references[] and links[]), ai_overview_expanded_element (components[] with references[]),
//                          ai_overview_video_element, ai_overview_table_element (references[]), and on Bing also
//                          ai_overview_organic_element. A top-level references[] repeats the sources of the whole block.
//                          A reference is { source, domain, url, title, text }.
//   local_pack             ONE item per business: rank_group 1..n is the slot; { title, domain, url, phone, cid, rating }.
// Meaning of the stored numbers (rank_runs.aio_cited / pack_position):
//   aio_cited      1 = AI Overview content was loaded and cites our domain; 0 = loaded, we are not cited;
//                  NULL = no AI Overview on that SERP, or one that was not loaded (unknown, never counted as "not cited").
//   pack_position  1..n = our slot; 0 = a local pack was shown and we are not in it; NULL = no local pack.
import { domainMatches, normalizeDomain } from './ranktrack.js';

const AIO_TYPES = new Set(['ai_overview', 'knowledge_graph_ai_overview_item']);
const REF_TYPES = new Set(['ai_overview_reference', 'link_element', 'ai_overview_organic_element']);

export function hostOf(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

// "Acme Roofing LLC" -> "Acme Roofing". Used for the name match in the local pack.
export function normName(s) {
  return String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9 ]+/g, ' ').replace(/\b(llc|inc|co|corp|ltd)\b/g, ' ').replace(/\s+/g, ' ').trim();
}

function settingsOf(project) {
  const s = project?.settings;
  if (!s) return {};
  if (typeof s === 'object') return s;
  try { return JSON.parse(s) || {}; } catch { return {}; }
}

// Names that count as "us" in a local pack: the project name (without a trailing "(...)") plus settings.business_names.
// A name match is an exact match after normalizing; a partial match is never used (a competitor called "Central Roof
// Repair Pros" must not count as us).
export function ownNames(project) {
  const set = new Set();
  const base = normName(String(project?.name || '').replace(/\s*\(.*?\)\s*$/, ''));
  if (base && base.split(' ').length >= 2) set.add(base);
  for (const n of [].concat(settingsOf(project).business_names || [])) { const v = normName(n); if (v) set.add(v); }
  return [...set];
}

function refMatches(ref, projectDomain) {
  return domainMatches(ref?.domain, projectDomain) || (!!ref?.url && domainMatches(hostOf(ref.url), projectDomain));
}

// Walks an element tree and returns every reference-like object in document order, de-duplicated by url (or domain).
function collectRefs(node, out, seen, depth = 0, inRefs = false) {
  if (!node || depth > 6) return;
  if (Array.isArray(node)) { for (const n of node) collectRefs(n, out, seen, depth + 1, inRefs); return; }
  if (typeof node !== 'object') return;
  if ((inRefs || REF_TYPES.has(node.type)) && (node.url || node.domain)) {
    const key = node.url || node.domain;
    if (!seen.has(key)) { seen.add(key); out.push({ type: node.type, domain: node.domain ? normalizeDomain(node.domain) : normalizeDomain(hostOf(node.url)), url: node.url || null, title: node.title || node.source || null }); }
  }
  for (const k of ['references', 'links', 'items', 'components']) if (node[k]) collectRefs(node[k], out, seen, depth + 1, k === 'references');
}

export function parseAiOverview(result, projectDomain) {
  const items = Array.isArray(result?.items) ? result.items : [];
  const types = Array.isArray(result?.item_types) ? result.item_types : [];
  const blocks = items.filter((i) => i && AIO_TYPES.has(i.type));
  const flagged = types.includes('ai_overview') || blocks.length > 0;
  if (!flagged) return { present: false, loaded: false, cited: null, ourUrls: [], ourRank: null, refCount: 0, refs: [], text: null };
  const refs = [];
  const seen = new Set();
  // Top-level references of the block first (the vendor lists them in the order Google shows them), then the nested ones.
  for (const b of blocks) { collectRefs(b.references, refs, seen, 0, true); collectRefs(b.items, refs, seen); }
  const hasContent = blocks.some((b) => (Array.isArray(b.items) && b.items.length) || b.markdown || (Array.isArray(b.references) && b.references.length));
  const asyncUnloaded = blocks.length > 0 && blocks.every((b) => b.asynchronous_ai_overview === true) && !hasContent;
  const loaded = hasContent && !asyncUnloaded;
  const ours = refs.filter((r) => refMatches(r, projectDomain));
  const first = ours.length ? refs.findIndex((r) => refMatches(r, projectDomain)) + 1 : null;
  // Element text first (plain); the block markdown can embed base64 images, so it is only a fallback, without them.
  const plain = (m) => String(m || '').replace(/!\[[^\]]*\]\(data:[^)]*\)/g, '').replace(/\s+/g, ' ').trim();
  const text = blocks.map((b) => (b.items || []).map((e) => e?.text).filter(Boolean).join(' ') || plain(b.markdown)).filter(Boolean).join('\n').slice(0, 400) || null;
  return {
    present: true,
    loaded,
    cited: loaded ? ours.length > 0 : null,
    ourUrls: [...new Set(ours.map((r) => r.url).filter(Boolean))].slice(0, 5),
    ourRank: first,
    refCount: refs.length,
    refs: refs.slice(0, 10).map((r) => ({ domain: r.domain, url: r.url, title: r.title ? String(r.title).slice(0, 120) : null })),
    text,
  };
}

export function parseLocalPack(result, project) {
  const items = (Array.isArray(result?.items) ? result.items : []).filter((i) => i && i.type === 'local_pack');
  if (!items.length) return { present: false, size: 0, position: null, matchedBy: null, slots: [] };
  const ordered = items.map((i, idx) => ({ i, rank: i.rank_group ?? idx + 1 })).sort((a, b) => a.rank - b.rank);
  const names = ownNames(project);
  const cid = String(settingsOf(project).gbp_cid || '').trim();
  const projectDomain = project?.domain;
  let position = 0;
  let matchedBy = null;
  const slots = ordered.map(({ i, rank }) => {
    const byDomain = domainMatches(i.domain, projectDomain) || (!!i.url && domainMatches(hostOf(i.url), projectDomain));
    const byCid = !!cid && String(i.cid || '') === cid;
    const byName = names.length > 0 && names.includes(normName(i.title));
    const mine = byDomain || byCid || byName;
    if (mine && !position) { position = rank; matchedBy = byCid ? 'cid' : byDomain ? 'domain' : 'name'; }
    return { rank, title: i.title ? String(i.title).slice(0, 120) : null, domain: i.domain ? normalizeDomain(i.domain) : null, phone: i.phone || null, cid: i.cid || null, rating: i.rating?.value ?? null, votes: i.rating?.votes_count ?? null, paid: !!i.is_paid, ours: mine };
  });
  return { present: true, size: slots.length, position: position || 0, matchedBy, slots: slots.slice(0, 5) };
}

// One call per stored row: the pieces rank_check writes.
export function parseOwnership(result, project) {
  const aio = parseAiOverview(result, project.domain);
  const pack = parseLocalPack(result, project);
  return {
    aio, pack,
    aioCited: aio.loaded && aio.cited != null ? (aio.cited ? 1 : 0) : null,
    packPosition: pack.present ? pack.position : null,
    stored: {
      aio: { present: aio.present, loaded: aio.loaded, cited: aio.cited, our_urls: aio.ourUrls, our_rank: aio.ourRank, ref_count: aio.refCount, refs: aio.refs },
      pack: { present: pack.present, size: pack.size, position: pack.present ? pack.position : null, matched_by: pack.matchedBy, slots: pack.slots },
    },
  };
}

/**
 * featureChanges(current, previous)
 *   current / previous: rank_runs-shaped rows { keyword_id, keyword, aio_cited, pack_position }, previous = each keyword's
 *   latest earlier stored run. Returns [{ keyword_id, keyword, kind, from, to }].
 *   aio_gained / aio_lost: aio_cited went 0 -> 1 / 1 -> 0 (both runs measured).
 *   pack_gained: our slot went from 0 (pack shown, we were not in it) to 1..n.   pack_lost: from 1..n to 0.
 *   pack_moved: both 1..n and different.  A pack that vanished or appeared with us absent raises nothing: that is Google's
 *   change, not ours. NULL on either side never raises an alert.
 */
export function featureChanges(current, previous) {
  const prev = new Map((previous || []).map((r) => [Number(r.keyword_id), r]));
  const num = (v) => (v == null ? null : Number(v));
  const out = [];
  for (const c of current || []) {
    const p = prev.get(Number(c.keyword_id));
    if (!p) continue;
    const ca = num(c.aio_cited); const pa = num(p.aio_cited);
    if (ca != null && pa != null && ca !== pa) out.push({ keyword_id: Number(c.keyword_id), keyword: c.keyword, kind: ca > pa ? 'aio_gained' : 'aio_lost', from: pa, to: ca });
    const cp = num(c.pack_position); const pp = num(p.pack_position);
    if (cp != null && pp != null && cp !== pp) {
      if (pp === 0 && cp >= 1) out.push({ keyword_id: Number(c.keyword_id), keyword: c.keyword, kind: 'pack_gained', from: pp, to: cp });
      else if (pp >= 1 && cp === 0) out.push({ keyword_id: Number(c.keyword_id), keyword: c.keyword, kind: 'pack_lost', from: pp, to: cp });
      else if (pp >= 1 && cp >= 1) out.push({ keyword_id: Number(c.keyword_id), keyword: c.keyword, kind: 'pack_moved', from: pp, to: cp });
    }
  }
  return out;
}

export const FEATURE_ALERT_LABELS = {
  aio_gained: 'Now cited in the AI Overview',
  aio_lost: 'No longer cited in the AI Overview',
  pack_gained: 'Now in the local pack',
  pack_lost: 'Dropped out of the local pack',
  pack_moved: 'Local pack slot changed',
};
